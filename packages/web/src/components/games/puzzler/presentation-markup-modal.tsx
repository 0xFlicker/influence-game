"use client";
/* eslint-disable @next/next/no-img-element -- Canvas frame snapshots & thumbnails use direct data/API URLs. */

import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type PointerEvent } from "react";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import { apiFetch } from "@/lib/api";
import {
  momentSnapshotUrl,
  uploadPresentationAttachment,
  type PuzzlerSource,
} from "@/lib/puzzler-api";
import { useAuthenticatedPuzzlerAssets } from "./puzzler-player";
import { PuzzlerStage } from "./puzzler-stage";
import { resolvePuzzlerBackgroundUrl } from "./puzzler-cues";

export type MarkupTool = "arrow" | "box" | "circle" | "pen" | "pin" | "text";

export type MarkupShape =
  | { id: string; tool: "arrow"; color: string; width: number; x1: number; y1: number; x2: number; y2: number }
  | { id: string; tool: "box"; color: string; width: number; x1: number; y1: number; x2: number; y2: number }
  | { id: string; tool: "circle"; color: string; width: number; x1: number; y1: number; x2: number; y2: number }
  | { id: string; tool: "pen"; color: string; width: number; points: Array<{ x: number; y: number }> }
  | { id: string; tool: "pin"; color: string; number: number; x: number; y: number }
  | { id: string; tool: "text"; color: string; x: number; y: number; text: string };

export interface MomentAnnotationDraft {
  id: string;
  momentId: string;
  ordinal: number;
  label: string;
  note: string;
  shapes: MarkupShape[];
  markupToken?: string;
  previewDataUrl?: string;
  customBaseDataUrl?: string;
}

const CANVAS_W = 1280;
const CANVAS_H = 720;

const COLORS = [
  { id: "red", value: "#ff4d5a", label: "Red" },
  { id: "amber", value: "#f5b942", label: "Amber" },
  { id: "cyan", value: "#38d9f5", label: "Cyan" },
  { id: "white", value: "#ffffff", label: "White" },
] as const;

const TOOLS: Array<{ id: MarkupTool; label: string; hint: string }> = [
  { id: "arrow", label: "Arrow", hint: "Drag to point at an element" },
  { id: "box", label: "Box", hint: "Drag to frame a region" },
  { id: "circle", label: "Circle", hint: "Drag to highlight an area" },
  { id: "pen", label: "Pen", hint: "Freehand sketch" },
  { id: "pin", label: "Pin", hint: "Click to drop numbered callout" },
  { id: "text", label: "Text", hint: "Click to add a short label" },
];

export function drawMarkupShapes(ctx: CanvasRenderingContext2D, shapes: readonly MarkupShape[]) {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const shape of shapes) {
    if (shape.tool === "arrow") {
      const dx = shape.x2 - shape.x1;
      const dy = shape.y2 - shape.y1;
      const len = Math.hypot(dx, dy);
      if (len < 2) continue;
      const angle = Math.atan2(dy, dx);
      const headLen = Math.max(16, shape.width * 4.5);
      // Dark outline halo for high contrast on any background
      ctx.strokeStyle = "rgba(0,0,0,0.65)";
      ctx.lineWidth = shape.width + 4;
      ctx.beginPath();
      ctx.moveTo(shape.x1, shape.y1);
      ctx.lineTo(shape.x2, shape.y2);
      ctx.stroke();

      ctx.strokeStyle = shape.color;
      ctx.fillStyle = shape.color;
      ctx.lineWidth = shape.width;
      ctx.beginPath();
      ctx.moveTo(shape.x1, shape.y1);
      ctx.lineTo(shape.x2, shape.y2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(shape.x2, shape.y2);
      ctx.lineTo(shape.x2 - headLen * Math.cos(angle - Math.PI / 6), shape.y2 - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(shape.x2 - headLen * Math.cos(angle + Math.PI / 6), shape.y2 - headLen * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (shape.tool === "box") {
      const x = Math.min(shape.x1, shape.x2);
      const y = Math.min(shape.y1, shape.y2);
      const w = Math.abs(shape.x2 - shape.x1);
      const h = Math.abs(shape.y2 - shape.y1);
      if (w < 2 && h < 2) continue;
      ctx.strokeStyle = "rgba(0,0,0,0.65)";
      ctx.lineWidth = shape.width + 4;
      ctx.strokeRect(x, y, w, h);
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = shape.width;
      ctx.strokeRect(x, y, w, h);
    } else if (shape.tool === "circle") {
      const cx = (shape.x1 + shape.x2) / 2;
      const cy = (shape.y1 + shape.y2) / 2;
      const rx = Math.abs(shape.x2 - shape.x1) / 2;
      const ry = Math.abs(shape.y2 - shape.y1) / 2;
      if (rx < 2 && ry < 2) continue;
      ctx.strokeStyle = "rgba(0,0,0,0.65)";
      ctx.lineWidth = shape.width + 4;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = shape.width;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (shape.tool === "pen") {
      if (shape.points.length < 2) continue;
      const trace = () => {
        ctx.beginPath();
        ctx.moveTo(shape.points[0]!.x, shape.points[0]!.y);
        for (let i = 1; i < shape.points.length; i++) {
          ctx.lineTo(shape.points[i]!.x, shape.points[i]!.y);
        }
        ctx.stroke();
      };
      ctx.strokeStyle = "rgba(0,0,0,0.6)";
      ctx.lineWidth = shape.width + 4;
      trace();
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = shape.width;
      trace();
    } else if (shape.tool === "pin") {
      const r = 18;
      ctx.beginPath();
      ctx.arc(shape.x, shape.y, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,0.8)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(shape.x, shape.y, r, 0, Math.PI * 2);
      ctx.fillStyle = shape.color;
      ctx.fill();
      ctx.fillStyle = shape.color === "#ffffff" || shape.color === "#f5b942" || shape.color === "#38d9f5" ? "#090a10" : "#ffffff";
      ctx.font = "bold 20px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(shape.number), shape.x, shape.y + 1);
    } else if (shape.tool === "text" && shape.text.trim()) {
      ctx.font = "600 22px ui-sans-serif, system-ui, sans-serif";
      const text = shape.text.trim();
      const metrics = ctx.measureText(text);
      const padX = 12;
      const padY = 7;
      const boxW = metrics.width + padX * 2;
      const boxH = 34 + padY;
      const rx = Math.max(8, Math.min(CANVAS_W - boxW - 8, shape.x));
      const ry = Math.max(8, Math.min(CANVAS_H - boxH - 8, shape.y - boxH / 2));
      ctx.fillStyle = "rgba(9,10,16,0.88)";
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.roundRect(rx, ry, boxW, boxH, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, rx + padX, ry + boxH / 2 + 1);
    }
  }
  ctx.restore();
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = src;
  });
}

async function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Fallback frame synthesizer when server-side headless Chromium snapshots aren't
 * available: composites the room backdrop, character cutouts, and any inline SVG
 * game board from the rendered stage onto a 1280x720 canvas so markup always has
 * visual context.
 */
async function compositeLiveStageFallback(
  ctx: CanvasRenderingContext2D,
  stageRoot: HTMLElement | null,
  source: PuzzlerSource,
  moment: SceneMoment,
) {
  ctx.fillStyle = "#090911";
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  const bgUrl = resolvePuzzlerBackgroundUrl(source, moment.scene);
  if (bgUrl) {
    try {
      const bg = await loadImageElement(bgUrl);
      const scale = Math.max(CANVAS_W / bg.width, CANVAS_H / bg.height);
      const w = bg.width * scale;
      const h = bg.height * scale;
      ctx.drawImage(bg, (CANVAS_W - w) / 2, (CANVAS_H - h) / 2, w, h);
    } catch {
      // Keep dark backdrop
    }
  }
  if (!stageRoot) return;
  const rootRect = stageRoot.getBoundingClientRect();
  if (rootRect.width <= 0 || rootRect.height <= 0) return;
  const sx = CANVAS_W / rootRect.width;
  const sy = CANVAS_H / rootRect.height;

  // Draw visible character / asset images
  for (const imgEl of Array.from(stageRoot.querySelectorAll("img"))) {
    if (!imgEl.complete || imgEl.naturalWidth === 0) continue;
    if (imgEl.closest("[data-scene-background]")) continue;
    const rect = imgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    try {
      ctx.drawImage(
        imgEl,
        (rect.left - rootRect.left) * sx,
        (rect.top - rootRect.top) * sy,
        rect.width * sx,
        rect.height * sy,
      );
    } catch {
      // Skip cross-origin image if any
    }
  }

  // Draw board panel backing & any inline SVG board artwork
  const panelEl = stageRoot.querySelector("[data-puzzler-board-panel]");
  if (panelEl) {
    const pRect = panelEl.getBoundingClientRect();
    ctx.fillStyle = "rgba(12,13,22,0.9)";
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(
      (pRect.left - rootRect.left) * sx,
      (pRect.top - rootRect.top) * sy,
      pRect.width * sx,
      pRect.height * sy,
      16,
    );
    ctx.fill();
    ctx.stroke();
  }
  for (const svgEl of Array.from(stageRoot.querySelectorAll("svg"))) {
    const rect = svgEl.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) continue;
    try {
      const serialized = new XMLSerializer().serializeToString(svgEl);
      const dataUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(serialized);
      const svgImg = await loadImageElement(dataUrl);
      ctx.drawImage(
        svgImg,
        (rect.left - rootRect.left) * sx,
        (rect.top - rootRect.top) * sy,
        rect.width * sx,
        rect.height * sy,
      );
    } catch {
      // Skip unserializable SVG
    }
  }
}

export function PresentationMarkupModal({
  gameId,
  source,
  moment,
  momentLabel,
  revision,
  audience,
  initial,
  onSave,
  onClose,
}: {
  gameId: string;
  source: PuzzlerSource;
  moment: SceneMoment;
  momentLabel: string;
  revision: string;
  audience: "combined" | "public";
  initial?: MomentAnnotationDraft;
  onSave: (draft: MomentAnnotationDraft) => void;
  onClose: () => void;
}) {
  const authenticatedSource = useAuthenticatedPuzzlerAssets(source);
  const [tool, setTool] = useState<MarkupTool>("arrow");
  const [color, setColor] = useState<string>(COLORS[0].value);
  const [strokeWidth, setStrokeWidth] = useState<number>(5);
  const [shapes, setShapes] = useState<MarkupShape[]>(() => initial?.shapes ?? []);
  const [activeShape, setActiveShape] = useState<MarkupShape | null>(null);
  const [pendingText, setPendingText] = useState<{ x: number; y: number; value: string } | null>(null);
  const [note, setNote] = useState<string>(initial?.note ?? "");
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(initial?.customBaseDataUrl ?? null);
  const [snapshotState, setSnapshotState] = useState<"loading" | "ready" | "fallback">(
    initial?.customBaseDataUrl ? "ready" : "loading",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveStageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isDrawingRef = useRef(false);

  // Fetch pixel-exact server snapshot when no custom pasted base image exists.
  useEffect(() => {
    if (initial?.customBaseDataUrl) return;
    const controller = new AbortController();
    let cancelled = false;
    const url = momentSnapshotUrl(gameId, {
      momentId: moment.id,
      revision,
      audience,
      width: CANVAS_W,
      height: CANVAS_H,
    });
    (async () => {
      try {
        const blob = await apiFetch<Blob | null>(
          url,
          { signal: controller.signal },
          async (res) => (res.status === 200 ? res.blob() : null),
        );
        if (cancelled) return;
        if (blob) {
          const dataUrl = await readBlobAsDataUrl(blob);
          if (!cancelled) {
            setSnapshotUrl(dataUrl);
            setSnapshotState("ready");
          }
          return;
        }
        setSnapshotState("fallback");
      } catch {
        if (!cancelled) setSnapshotState("fallback");
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [gameId, moment.id, revision, audience, initial?.customBaseDataUrl]);

  // Repaint vector overlay canvas whenever shapes change.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    const list = activeShape ? [...shapes, activeShape] : shapes;
    drawMarkupShapes(ctx, list);
  }, [shapes, activeShape]);

  // Escape closes modal (unless typing in text callout input).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pendingText) {
          setPendingText(null);
        } else if (!saving) {
          onClose();
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !pendingText) {
        const activeTag = document.activeElement?.tagName;
        if (activeTag !== "TEXTAREA" && activeTag !== "INPUT") {
          e.preventDefault();
          setShapes(prev => prev.slice(0, -1));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingText, saving, onClose]);

  const toCanvasPoint = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * CANVAS_W,
      y: ((e.clientY - rect.top) / rect.height) * CANVAS_H,
    };
  };

  const commitPendingText = useCallback(() => {
    if (!pendingText) return;
    const trimmed = pendingText.value.trim();
    if (trimmed) {
      setShapes(prev => [...prev, {
        id: crypto.randomUUID(),
        tool: "text",
        color,
        x: pendingText.x,
        y: pendingText.y,
        text: trimmed,
      }]);
    }
    setPendingText(null);
  }, [pendingText, color]);

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (pendingText) {
      commitPendingText();
      return;
    }
    const pt = toCanvasPoint(e);
    if (tool === "pin") {
      const nextNum = shapes.filter(s => s.tool === "pin").length + 1;
      setShapes(prev => [...prev, { id: crypto.randomUUID(), tool: "pin", color, number: nextNum, x: pt.x, y: pt.y }]);
      return;
    }
    if (tool === "text") {
      setPendingText({ x: pt.x, y: pt.y, value: "" });
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    isDrawingRef.current = true;
    const id = crypto.randomUUID();
    if (tool === "pen") {
      setActiveShape({ id, tool: "pen", color, width: strokeWidth, points: [pt] });
    } else {
      setActiveShape({ id, tool, color, width: strokeWidth, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const pt = toCanvasPoint(e);
    setActiveShape(prev => {
      if (!prev) return prev;
      if (prev.tool === "pen") return { ...prev, points: [...prev.points, pt] };
      if (prev.tool === "arrow" || prev.tool === "box" || prev.tool === "circle") {
        return { ...prev, x2: pt.x, y2: pt.y };
      }
      return prev;
    });
  };

  const onPointerUp = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    if (activeShape) {
      setShapes(prev => [...prev, activeShape]);
      setActiveShape(null);
    }
  };

  const handleImageFile = async (file: File) => {
    try {
      const dataUrl = await readBlobAsDataUrl(file);
      setSnapshotUrl(dataUrl);
      setSnapshotState("ready");
      setError(null);
    } catch {
      setError("Could not read that image file.");
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgItem = items.find(item => item.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (file) {
      e.preventDefault();
      void handleImageFile(file);
    }
  };

  const handleSave = async () => {
    if (pendingText) commitPendingText();
    const trimmedNote = note.trim();
    const hasVisualMarkup = shapes.length > 0 || Boolean(snapshotUrl && initial?.customBaseDataUrl);
    if (!trimmedNote && shapes.length === 0) {
      setError("Draw on the frame or write a note before adding this annotation.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let markupToken = initial?.markupToken;
      let previewDataUrl = initial?.previewDataUrl;

      // Always flatten & upload the frame PNG whenever the operator drew shapes,
      // pasted a custom image, or we have a rendered frame snapshot to show Codex.
      if (hasVisualMarkup || snapshotUrl) {
        const out = document.createElement("canvas");
        out.width = CANVAS_W;
        out.height = CANVAS_H;
        const ctx = out.getContext("2d");
        if (!ctx) throw new Error("Canvas rendering is unavailable");
        if (snapshotUrl) {
          const baseImg = await loadImageElement(snapshotUrl);
          ctx.fillStyle = "#090911";
          ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
          const scale = Math.min(CANVAS_W / baseImg.width, CANVAS_H / baseImg.height);
          const w = baseImg.width * scale;
          const h = baseImg.height * scale;
          ctx.drawImage(baseImg, (CANVAS_W - w) / 2, (CANVAS_H - h) / 2, w, h);
        } else {
          await compositeLiveStageFallback(ctx, liveStageRef.current, authenticatedSource, moment);
        }
        drawMarkupShapes(ctx, shapes);
        const blob = await new Promise<Blob | null>(resolve => out.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("Could not encode marked-up PNG");
        const uploaded = await uploadPresentationAttachment(blob);
        markupToken = uploaded.token;
        previewDataUrl = out.toDataURL("image/png");
      }

      onSave({
        id: initial?.id ?? crypto.randomUUID(),
        momentId: moment.id,
        ordinal: moment.ordinal,
        label: momentLabel,
        note: trimmedNote || "See marked-up frame.",
        shapes,
        markupToken,
        previewDataUrl,
        ...(snapshotUrl ? { customBaseDataUrl: snapshotUrl } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save annotation.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Annotate moment ${moment.ordinal}`}
      onPaste={handlePaste}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 backdrop-blur-sm sm:p-6"
    >
      <div className="flex max-h-[94vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#0c0d14] text-white shadow-2xl">
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-cyan-200/75">
              Moment #{moment.ordinal} · {moment.scene.kind}
            </p>
            <h2 className="truncate text-sm font-semibold text-white">{momentLabel}</h2>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={e => {
                const file = e.target.files?.[0];
                if (file) void handleImageFile(file);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:border-white/30 hover:text-white"
              title="Replace backdrop with an uploaded or pasted (Cmd+V) screenshot"
            >
              Upload / Paste frame
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              aria-label="Close annotation editor"
              className="rounded-md px-2 py-1 text-sm text-white/65 hover:bg-white/10 hover:text-white"
            >
              ✕
            </button>
          </div>
        </header>

        {/* Drawing toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-white/[0.02] px-4 py-2">
          <div role="group" aria-label="Markup tools" className="flex flex-wrap items-center gap-1">
            {TOOLS.map(item => (
              <button
                key={item.id}
                type="button"
                title={item.hint}
                aria-pressed={tool === item.id}
                onClick={() => setTool(item.id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  tool === item.id
                    ? "bg-cyan-400/20 text-cyan-100 ring-1 ring-cyan-400/50"
                    : "text-white/70 hover:bg-white/[0.06] hover:text-white"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div role="group" aria-label="Stroke color" className="flex items-center gap-1.5">
              {COLORS.map(c => (
                <button
                  key={c.id}
                  type="button"
                  aria-label={c.label}
                  aria-pressed={color === c.value}
                  onClick={() => setColor(c.value)}
                  className={`size-5 rounded-full transition ${
                    color === c.value ? "ring-2 ring-white ring-offset-2 ring-offset-[#0c0d14]" : "opacity-75 hover:opacity-100"
                  }`}
                  style={{ backgroundColor: c.value }}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={() => setStrokeWidth(w => (w === 5 ? 9 : 5))}
              className="rounded-md border border-white/15 px-2 py-1 text-[11px] text-white/75 hover:border-white/30 hover:text-white"
            >
              {strokeWidth === 5 ? "Thin" : "Bold"}
            </button>
            <button
              type="button"
              disabled={shapes.length === 0}
              onClick={() => setShapes(prev => prev.slice(0, -1))}
              className="rounded-md border border-white/15 px-2 py-1 text-xs text-white/75 hover:border-white/30 hover:text-white disabled:opacity-35"
            >
              Undo
            </button>
            <button
              type="button"
              disabled={shapes.length === 0}
              onClick={() => setShapes([])}
              className="rounded-md border border-white/15 px-2 py-1 text-xs text-white/75 hover:border-red-400/40 hover:text-red-200 disabled:opacity-35"
            >
              Clear
            </button>
          </div>
        </div>

        {/* Interactive 16:9 canvas stage */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3">
          <div className="relative mx-auto aspect-video w-full max-w-[880px] overflow-hidden rounded-xl border border-white/15 bg-[#090911] select-none">
            {snapshotUrl ? (
              <img
                src={snapshotUrl}
                alt={`Moment ${moment.ordinal} frame`}
                draggable={false}
                className="pointer-events-none h-full w-full object-contain"
              />
            ) : (
              <div ref={liveStageRef} className="pointer-events-none h-full w-full">
                <PuzzlerStage
                  picture={{
                    kind: "puzzler",
                    gameId: authenticatedSource.gameId,
                    moment,
                    seats: authenticatedSource.seats,
                    backgroundUrl: resolvePuzzlerBackgroundUrl(authenticatedSource, moment.scene),
                    boardMode: "auto",
                  }}
                  elapsedMs={1500}
                  durationMs={4000}
                  reducedMotion
                  viewport={{ width: 880, height: 495 }}
                />
              </div>
            )}

            {snapshotState === "loading" && (
              <span className="pointer-events-none absolute right-2 top-2 rounded-full bg-black/75 px-2.5 py-0.5 text-[11px] text-white/70">
                Capturing crisp frame…
              </span>
            )}

            <canvas
              ref={canvasRef}
              width={CANVAS_W}
              height={CANVAS_H}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              className="absolute inset-0 h-full w-full cursor-crosshair touch-none"
            />

            {pendingText && (
              <div
                style={{
                  left: `${Math.min(72, Math.max(4, (pendingText.x / CANVAS_W) * 100))}%`,
                  top: `${Math.min(82, Math.max(8, (pendingText.y / CANVAS_H) * 100))}%`,
                }}
                className="absolute z-20 flex items-center gap-1.5 rounded-lg border border-cyan-400/50 bg-[#0b0d15]/95 p-1.5 shadow-xl"
              >
                <input
                  autoFocus
                  type="text"
                  maxLength={80}
                  value={pendingText.value}
                  placeholder="Callout label…"
                  onChange={e => setPendingText(prev => prev ? { ...prev, value: e.target.value } : null)}
                  onKeyDown={e => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitPendingText();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setPendingText(null);
                    }
                  }}
                  className="w-44 rounded bg-white/5 px-2 py-1 text-xs text-white focus:outline-none"
                />
                <button
                  type="button"
                  onClick={commitPendingText}
                  className="rounded bg-cyan-500/25 px-2 py-1 text-xs font-medium text-cyan-100 hover:bg-cyan-500/35"
                >
                  Place
                </button>
              </div>
            )}
          </div>

          {/* Per-moment note */}
          <div className="mx-auto mt-3 w-full max-w-[880px] space-y-1.5">
            <label className="block text-xs font-medium text-white/75">
              Annotation note for Moment #{moment.ordinal}
              <textarea
                rows={3}
                maxLength={4000}
                value={note}
                onInput={e => { setNote(e.currentTarget.value); setError(null); }}
                onChange={e => { setNote(e.target.value); setError(null); }}
                placeholder="Describe what should change at this moment (e.g. 'Pin 1: show both face-down cups here; Pin 2: keep Round # visible')."
                className="mt-1.5 block w-full resize-none rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white placeholder:text-white/35 focus:border-cyan-400/50 focus:outline-none"
              />
            </label>
            {error && <p role="alert" className="text-xs text-red-200">{error}</p>}
          </div>
        </div>

        {/* Footer */}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 px-4 py-3">
          <p className="text-xs text-white/50">
            {shapes.length > 0
              ? `${shapes.length} markup ${shapes.length === 1 ? "element" : "elements"} · Cmd+Z to undo · Cmd+V to paste screenshot`
              : "Draw arrows, boxes, pins, or labels on the frame — or leave a text note only."}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-md border border-white/15 px-3 py-1.5 text-xs font-medium text-white/80 hover:border-white/30 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || (!note.trim() && shapes.length === 0)}
              onClick={() => void handleSave()}
              className="influence-button-primary rounded-md px-4 py-1.5 text-xs font-medium disabled:opacity-45"
            >
              {saving ? "Uploading markup…" : initial ? "Update annotation" : "Add annotation"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
