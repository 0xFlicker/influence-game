import type { CSSProperties, ReactNode } from "react";
import type {
  ScenePlayerLabel,
  SceneSvgBlock,
  SceneSvgElement,
  SceneSvgPoint,
} from "@influence/engine/competitions/scene";
import {
  SCENE_SVG_MAX_COORD,
  SCENE_SVG_MAX_DEPTH,
  SCENE_SVG_MAX_ELEMENTS,
  SCENE_SVG_MAX_PATH_LENGTH,
  SCENE_SVG_MAX_POINTS,
  SCENE_SVG_MAX_TEXT_LENGTH,
  SCENE_SVG_MAX_VIEWBOX,
  SCENE_SVG_MIN_COORD,
} from "@influence/engine/competitions/scene-svg-limits";
import type { PuzzlerCastMember } from "../../../lib/puzzler-api";

export const PUZZLER_SEAT_COLORS = [
  "#f0bd76",
  "#91bff5",
  "#c4a1ed",
  "#8ed6ad",
  "#f5a4ae",
  "#8ce0dd",
] as const;

export const PUZZLER_SEAT_SYMBOLS = [
  "●",
  "■",
  "▲",
  "◆",
  "✚",
  "✦",
  "⬟",
  "✳",
  "◐",
  "⊙",
  "⊞",
  "≋",
] as const;

export function puzzlerSeatColor(
  seats: readonly Pick<PuzzlerCastMember, "id">[],
  playerId: string,
): string {
  const index = seats.findIndex((seat) => seat.id === playerId);
  if (index < 0) return "#ded5c3";
  return PUZZLER_SEAT_COLORS[index % PUZZLER_SEAT_COLORS.length] ?? "#ded5c3";
}

export function puzzlerSeatSymbol(
  seats: readonly Pick<PuzzlerCastMember, "id">[],
  playerId: string,
): string {
  const index = seats.findIndex((seat) => seat.id === playerId);
  if (index < 0) return "•";
  return PUZZLER_SEAT_SYMBOLS[index] ?? String(index + 1);
}

export function puzzlerSeatNumber(
  seats: readonly Pick<PuzzlerCastMember, "id">[],
  playerId: string,
): number | null {
  const index = seats.findIndex((seat) => seat.id === playerId);
  return index >= 0 ? index + 1 : null;
}

export function puzzlerSeatBadge(
  seats: readonly Pick<PuzzlerCastMember, "id">[],
  playerId: string,
  long = false,
): string {
  const num = puzzlerSeatNumber(seats, playerId);
  if (num === null) return "";
  const symbol = puzzlerSeatSymbol(seats, playerId);
  return long ? `${symbol} Seat ${num}` : `${symbol} ${num}`;
}

export function puzzlerSeatName(
  seats: readonly Pick<PuzzlerCastMember, "id" | "name">[],
  playerId: string,
  playerLabels?: readonly ScenePlayerLabel[],
): string {
  const name = seats.find((seat) => seat.id === playerId)?.name ?? playerId;
  const assignment = playerLabels?.find((entry) => entry.playerId === playerId);
  return assignment ? `${name} · ${assignment.label}` : name;
}

const SVG_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SVG_RGB_COLOR =
  /^rgba?\(\s*\d{1,3}%?\s*(?:,\s*\d{1,3}%?\s*,\s*\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?|\s+\d{1,3}%?\s+\d{1,3}%?(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?)\s*\)$/;
const SVG_HSL_COLOR =
  /^hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg)?\s*(?:,\s*\d{1,3}(?:\.\d+)?%\s*,\s*\d{1,3}(?:\.\d+)?%(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?|\s+\d{1,3}(?:\.\d+)?%\s+\d{1,3}(?:\.\d+)?%(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?)\s*\)$/;
const SVG_SAFE_KEYWORDS = new Set(["none", "transparent", "currentColor"]);
const SVG_DASHARRAY = /^\d+(?:\.\d+)?(?:[\s,]+\d+(?:\.\d+)?)*$/;
const SVG_PATH_DATA = /^\s*[Mm][MmZzLlHhVvCcSsQqTtAa0-9.,+\-\s]*$/;
const SVG_TRANSFORM_OP = /(translate|scale|rotate|skewX|skewY|matrix)\(\s*([^()]*)\s*\)/g;
const SVG_UNSAFE_TEXT = /[<>]|javascript:|vbscript:|data:text\/html|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/i;

const FONT_WEIGHT_MAP: Record<"normal" | "medium" | "semibold" | "bold", number> = {
  normal: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
};

function isFiniteCoord(value: number): boolean {
  return Number.isFinite(value) && value >= SCENE_SVG_MIN_COORD && value <= SCENE_SVG_MAX_COORD;
}

function isPositiveSize(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= SCENE_SVG_MAX_VIEWBOX;
}

function isNonNegativeRadius(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= SCENE_SVG_MAX_VIEWBOX;
}

function isUnitNumber(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

export function sanitizeSvgColor(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  if (
    SVG_SAFE_KEYWORDS.has(trimmed) ||
    SVG_HEX_COLOR.test(trimmed) ||
    SVG_RGB_COLOR.test(trimmed) ||
    SVG_HSL_COLOR.test(trimmed)
  ) {
    return trimmed;
  }
  return undefined;
}

export function sanitizeSvgTransform(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return undefined;
  let cursor = 0;
  let count = 0;
  SVG_TRANSFORM_OP.lastIndex = 0;
  for (
    let match = SVG_TRANSFORM_OP.exec(trimmed);
    match !== null;
    match = SVG_TRANSFORM_OP.exec(trimmed)
  ) {
    const gap = trimmed.slice(cursor, match.index);
    if (gap && !/^[\s,]+$/.test(gap)) return undefined;
    cursor = match.index + match[0].length;
    count++;
    const fn = match[1]!;
    const rawArgs = match[2]!.trim().split(/[\s,]+/).filter(Boolean);
    const nums = rawArgs.map(Number);
    if (
      nums.some(
        (n) => !Number.isFinite(n) || n < -SCENE_SVG_MAX_COORD || n > SCENE_SVG_MAX_COORD,
      )
    ) {
      return undefined;
    }
    const validArity =
      fn === "translate" || fn === "scale"
        ? nums.length === 1 || nums.length === 2
        : fn === "rotate"
          ? nums.length === 1 || nums.length === 3
          : fn === "skewX" || fn === "skewY"
            ? nums.length === 1
            : nums.length === 6;
    if (!validArity) return undefined;
  }
  return count > 0 && cursor === trimmed.length ? trimmed : undefined;
}

function sanitizeSvgText(value: string | undefined): string {
  if (typeof value !== "string") return "";
  if (SVG_UNSAFE_TEXT.test(value)) return "";
  return value.slice(0, SCENE_SVG_MAX_TEXT_LENGTH);
}

function formatPoints(points: readonly SceneSvgPoint[], minCount: number): string | null {
  if (!Array.isArray(points) || points.length < minCount || points.length > SCENE_SVG_MAX_POINTS) {
    return null;
  }
  const serialized: string[] = [];
  for (const pt of points) {
    if (!pt || !isFiniteCoord(pt.x) || !isFiniteCoord(pt.y)) return null;
    serialized.push(`${pt.x},${pt.y}`);
  }
  return serialized.join(" ");
}

interface RenderContext {
  seats: readonly Pick<PuzzlerCastMember, "id" | "name">[];
  playerLabels?: readonly ScenePlayerLabel[];
  count: number;
}

function buildPresentationProps(
  el: SceneSvgElement,
  seats: readonly Pick<PuzzlerCastMember, "id" | "name">[],
) {
  const seatColor = el.seatColorOf ? puzzlerSeatColor(seats, el.seatColorOf) : undefined;
  let fill = sanitizeSvgColor(el.fill);
  let stroke = sanitizeSvgColor(el.stroke);

  if (seatColor) {
    if (el.kind === "line") {
      if (stroke === undefined) stroke = seatColor;
    } else if (el.kind === "polyline" && (fill === undefined || fill === "none")) {
      if (stroke === undefined) stroke = seatColor;
      if (fill === undefined) fill = "none";
    } else if (fill === "none" && stroke === undefined) {
      stroke = seatColor;
    } else if (fill === undefined) {
      fill = seatColor;
    }
  } else if (el.kind === "polyline" && fill === undefined) {
    fill = "none";
  } else if (el.kind === "text" && fill === undefined) {
    fill = "#f7f4ee";
  }

  const strokeWidth =
    el.strokeWidth !== undefined && Number.isFinite(el.strokeWidth) && el.strokeWidth >= 0 && el.strokeWidth <= 128
      ? el.strokeWidth
      : undefined;
  const strokeDasharray =
    typeof el.strokeDasharray === "string" && SVG_DASHARRAY.test(el.strokeDasharray.trim())
      ? el.strokeDasharray.trim()
      : undefined;
  const strokeLinecap =
    el.strokeLinecap === "butt" || el.strokeLinecap === "round" || el.strokeLinecap === "square"
      ? el.strokeLinecap
      : undefined;
  const strokeLinejoin =
    el.strokeLinejoin === "miter" || el.strokeLinejoin === "round" || el.strokeLinejoin === "bevel"
      ? el.strokeLinejoin
      : undefined;
  const opacity = el.opacity !== undefined && isUnitNumber(el.opacity) ? el.opacity : undefined;
  const fillOpacity =
    el.fillOpacity !== undefined && isUnitNumber(el.fillOpacity) ? el.fillOpacity : undefined;
  const strokeOpacity =
    el.strokeOpacity !== undefined && isUnitNumber(el.strokeOpacity) ? el.strokeOpacity : undefined;
  const transform = sanitizeSvgTransform(el.transform);

  return {
    ...(fill !== undefined ? { fill } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(strokeWidth !== undefined ? { strokeWidth } : {}),
    ...(strokeDasharray !== undefined ? { strokeDasharray } : {}),
    ...(strokeLinecap !== undefined ? { strokeLinecap } : {}),
    ...(strokeLinejoin !== undefined ? { strokeLinejoin } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(fillOpacity !== undefined ? { fillOpacity } : {}),
    ...(strokeOpacity !== undefined ? { strokeOpacity } : {}),
    ...(transform !== undefined ? { transform } : {}),
    ...(el.kind === "g" && seatColor ? { style: { color: seatColor } satisfies CSSProperties } : {}),
  };
}

function renderSvgElement(
  el: SceneSvgElement,
  key: string,
  depth: number,
  ctx: RenderContext,
): ReactNode {
  if (depth > SCENE_SVG_MAX_DEPTH || ctx.count >= SCENE_SVG_MAX_ELEMENTS) return null;
  ctx.count += 1;
  const presentation = buildPresentationProps(el, ctx.seats);

  switch (el.kind) {
    case "rect": {
      if (
        !isFiniteCoord(el.x) ||
        !isFiniteCoord(el.y) ||
        !isPositiveSize(el.width) ||
        !isPositiveSize(el.height)
      ) {
        return null;
      }
      const rx = el.rx !== undefined && isNonNegativeRadius(el.rx) ? el.rx : undefined;
      const ry = el.ry !== undefined && isNonNegativeRadius(el.ry) ? el.ry : undefined;
      return (
        <rect
          key={key}
          x={el.x}
          y={el.y}
          width={el.width}
          height={el.height}
          rx={rx}
          ry={ry}
          {...presentation}
        />
      );
    }
    case "circle": {
      if (!isFiniteCoord(el.cx) || !isFiniteCoord(el.cy) || !isPositiveSize(el.r)) return null;
      return <circle key={key} cx={el.cx} cy={el.cy} r={el.r} {...presentation} />;
    }
    case "ellipse": {
      if (
        !isFiniteCoord(el.cx) ||
        !isFiniteCoord(el.cy) ||
        !isPositiveSize(el.rx) ||
        !isPositiveSize(el.ry)
      ) {
        return null;
      }
      return (
        <ellipse key={key} cx={el.cx} cy={el.cy} rx={el.rx} ry={el.ry} {...presentation} />
      );
    }
    case "line": {
      if (
        !isFiniteCoord(el.x1) ||
        !isFiniteCoord(el.y1) ||
        !isFiniteCoord(el.x2) ||
        !isFiniteCoord(el.y2)
      ) {
        return null;
      }
      return (
        <line key={key} x1={el.x1} y1={el.y1} x2={el.x2} y2={el.y2} {...presentation} />
      );
    }
    case "polyline": {
      const points = formatPoints(el.points, 2);
      if (!points) return null;
      return <polyline key={key} points={points} {...presentation} />;
    }
    case "polygon": {
      const points = formatPoints(el.points, 3);
      if (!points) return null;
      return <polygon key={key} points={points} {...presentation} />;
    }
    case "path": {
      if (
        typeof el.d !== "string" ||
        !el.d.trim() ||
        el.d.length > SCENE_SVG_MAX_PATH_LENGTH ||
        !SVG_PATH_DATA.test(el.d)
      ) {
        return null;
      }
      return <path key={key} d={el.d} {...presentation} />;
    }
    case "text": {
      if (!isFiniteCoord(el.x) || !isFiniteCoord(el.y)) return null;
      const parts: string[] = [];
      if (el.seatSymbolOf) parts.push(puzzlerSeatSymbol(ctx.seats, el.seatSymbolOf));
      if (el.seatNameOf) parts.push(puzzlerSeatName(ctx.seats, el.seatNameOf, ctx.playerLabels));
      const safeText = sanitizeSvgText(el.text);
      if (safeText) parts.push(safeText);
      const content = parts.join(" ").trim();
      if (!content) return null;
      const fontSize =
        el.fontSize !== undefined && Number.isFinite(el.fontSize) && el.fontSize >= 4 && el.fontSize <= 256
          ? el.fontSize
          : undefined;
      const fontWeight = el.fontWeight ? FONT_WEIGHT_MAP[el.fontWeight] : undefined;
      const textAnchor =
        el.textAnchor === "start" || el.textAnchor === "middle" || el.textAnchor === "end"
          ? el.textAnchor
          : undefined;
      const dominantBaseline =
        el.dominantBaseline === "auto" ||
        el.dominantBaseline === "middle" ||
        el.dominantBaseline === "central" ||
        el.dominantBaseline === "hanging"
          ? el.dominantBaseline
          : undefined;
      return (
        <text
          key={key}
          x={el.x}
          y={el.y}
          fontSize={fontSize}
          fontWeight={fontWeight}
          textAnchor={textAnchor}
          dominantBaseline={dominantBaseline}
          {...presentation}
        >
          {content}
        </text>
      );
    }
    case "g": {
      if (!Array.isArray(el.children) || el.children.length === 0) return null;
      return (
        <g key={key} {...presentation}>
          {el.children.map((child, index) =>
            renderSvgElement(child, `${key}.${index}`, depth + 1, ctx),
          )}
        </g>
      );
    }
    default:
      return null;
  }
}

export interface PuzzlerSvgBoardProps {
  block: SceneSvgBlock;
  seats: readonly Pick<PuzzlerCastMember, "id" | "name">[];
  playerLabels?: readonly ScenePlayerLabel[];
  className?: string;
  style?: CSSProperties;
}

/** Safe, bounded declarative SVG board renderer using only validated primitives inside a fixed viewBox. */
export function PuzzlerSvgBoard({
  block,
  seats,
  playerLabels,
  className,
  style,
}: PuzzlerSvgBoardProps) {
  const width = isPositiveSize(block.viewBox?.width) ? block.viewBox.width : 100;
  const height = isPositiveSize(block.viewBox?.height) ? block.viewBox.height : 100;
  const safeTitle = sanitizeSvgText(block.title) || "Game board";
  const ctx: RenderContext = { seats, playerLabels, count: 0 };

  return (
    <svg
      role="img"
      aria-label={safeTitle}
      data-scene-svg="true"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      width="100%"
      height="100%"
      className={className}
      style={{ display: "block", maxWidth: "100%", maxHeight: "100%", ...style }}
    >
      <title>{safeTitle}</title>
      {Array.isArray(block.elements)
        ? block.elements.map((element, index) => renderSvgElement(element, `e-${index}`, 0, ctx))
        : null}
    </svg>
  );
}
