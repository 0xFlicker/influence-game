import type { CSSProperties } from "react";
import type {
  SceneBlock,
  SceneCell,
  ScenePlayerLabel,
} from "@influence/engine/competitions/scene";
import type { PuzzlerCastMember } from "../../../lib/puzzler-api";
import { HousePortrait } from "../../watch/house-conversation";
import {
  PuzzlerSvgBoard,
  puzzlerSeatBadge,
  puzzlerSeatColor,
  puzzlerSeatName,
  puzzlerSeatSymbol,
} from "./puzzler-svg-board";

type InventoryBlock = Extract<SceneBlock, { kind: "inventory" }>;
type InventoryItem = InventoryBlock["owners"][number]["items"][number];

const SUIT_COLORS: Record<string, string> = {
  red: "#e6959d",
  blue: "#a3c8f6",
  green: "#a3d7b0",
  yellow: "#efd790",
  black: "#bbbaca",
};

function axisLabel(index: number): string {
  return index < 26
    ? String.fromCharCode(65 + index)
    : "A" + String.fromCharCode(65 + index - 26);
}

function itemCountLabel(item: InventoryItem): string | undefined {
  if (item.count === undefined) return undefined;
  return item.appearance?.kind === "card" ? `×${item.count}` : String(item.count);
}

function clampProgress(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.max(0, Math.min(0.999999, progress));
}

function pageIndexFor(count: number, progress: number): number {
  if (count <= 1) return 0;
  return Math.min(count - 1, Math.floor(clampProgress(progress) * count));
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const safeSize = Math.max(1, size);
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    pages.push(items.slice(i, i + safeSize));
  }
  return pages;
}

export function splitTextPages(text: string, maxChars: number): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [""];
  const lineWeight = 36;
  const paragraphs = normalized.split("\n");
  const pages: string[] = [];
  let current = "";
  let currentCost = 0;

  const pushParagraph = (paragraph: string) => {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      // Preserve intentional blank lines within a page without starting a page with whitespace.
      if (current && !current.endsWith("\n\n") && currentCost + lineWeight <= maxChars) {
        current += "\n";
        currentCost += lineWeight;
      }
      return;
    }
    const costWithBreak = current ? lineWeight + trimmed.length : trimmed.length;
    if (current && currentCost + costWithBreak <= maxChars) {
      current = `${current}\n${trimmed}`;
      currentCost += costWithBreak;
      return;
    }
    if (!current && trimmed.length <= maxChars) {
      current = trimmed;
      currentCost = trimmed.length;
      return;
    }
    if (current) {
      pages.push(current.trimEnd());
      current = "";
      currentCost = 0;
    }
    if (trimmed.length <= maxChars) {
      current = trimmed;
      currentCost = trimmed.length;
      return;
    }
    // Single paragraph exceeds maxChars: wrap cleanly at word boundaries.
    const words = trimmed.split(/\s+/u);
    for (const word of words) {
      if (!current) {
        current = word;
        currentCost = word.length;
      } else if (currentCost + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
        currentCost += 1 + word.length;
      } else {
        pages.push(current);
        current = word;
        currentCost = word.length;
      }
    }
  };

  for (const paragraph of paragraphs) {
    pushParagraph(paragraph);
  }
  if (current.trim()) pages.push(current.trimEnd());
  return pages.length > 0 ? pages : [""];
}

function ShapeMini({
  cells,
  label,
  color,
  size = 14,
}: {
  cells: readonly SceneCell[];
  label: string;
  color: string;
  size?: number;
}) {
  const width = Math.max(1, ...cells.map((cell) => cell.column + 1));
  const height = Math.max(1, ...cells.map((cell) => cell.row + 1));
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={label}
      className="shrink-0"
    >
      {cells.map(({ column, row }) => (
        <rect
          key={`${column},${row}`}
          x={column + 0.08}
          y={row + 0.08}
          width={0.84}
          height={0.84}
          rx={0.12}
          fill={color}
        />
      ))}
    </svg>
  );
}

function ItemChip({
  item,
  color,
  compact,
}: {
  item: InventoryItem;
  color: string;
  compact: boolean;
}) {
  const card = item.appearance?.kind === "card" ? item.appearance : null;
  const cardColor = card ? (SUIT_COLORS[card.suit] ?? color) : undefined;
  const count = itemCountLabel(item);
  return (
    <span
      className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] leading-tight text-[#f7f4ee]"
      style={{
        background: "rgba(255,255,255,0.09)",
        boxShadow: cardColor ? `inset 0 0 0 1px ${cardColor}` : "inset 0 0 0 1px rgba(255,255,255,0.12)",
      }}
    >
      {item.appearance?.kind === "shape" && (
        <ShapeMini
          cells={item.appearance.cells}
          label={item.label}
          color={color}
          size={compact ? 12 : 14}
        />
      )}
      {card && !compact && (
        <span
          role="img"
          aria-label={`${card.suit} card`}
          style={{
            width: 8,
            height: 12,
            borderRadius: 2,
            border: `2px solid ${cardColor}`,
            flexShrink: 0,
          }}
        />
      )}
      {item.appearance?.kind !== "shape" && (
        <span className="min-w-0 break-words [overflow-wrap:anywhere]">{item.label}</span>
      )}
      {count !== undefined && (
        <span className="shrink-0 font-semibold tabular-nums text-[#efdaa7]">{count}</span>
      )}
    </span>
  );
}

function GridBoard({
  block,
  seats,
  playerLabels,
}: {
  block: Extract<SceneBlock, { kind: "grid" }>;
  seats: readonly PuzzlerCastMember[];
  playerLabels?: readonly ScenePlayerLabel[];
}) {
  const marks = new Map(block.cells.map((cell) => [`${cell.column},${cell.row}`, cell]));
  const gutter = block.coordinates ? 0.55 : 0.04;
  return (
    <svg
      role="img"
      aria-label={`${block.width} by ${block.height} board`}
      data-scene-grid="true"
      viewBox={`${-gutter} ${-gutter} ${block.width + gutter + 0.04} ${block.height + gutter + 0.04}`}
      preserveAspectRatio="xMidYMid meet"
      width="100%"
      height="100%"
      style={{ display: "block", maxWidth: "100%", maxHeight: "100%" }}
    >
      {block.coordinates && (
        <g textAnchor="middle" dominantBaseline="middle" fontSize="0.33" fill="#f5eacf">
          {Array.from({ length: block.width }, (_, i) => (
            <text key={`col-${i}`} x={i + 0.5} y={-0.22}>
              {axisLabel(i)}
            </text>
          ))}
          {Array.from({ length: block.height }, (_, i) => (
            <text key={`row-${i}`} x={-0.24} y={i + 0.51}>
              {i + 1}
            </text>
          ))}
        </g>
      )}
      {Array.from({ length: block.width * block.height }, (_, index) => {
        const column = index % block.width;
        const row = Math.floor(index / block.width);
        const key = `${column},${row}`;
        const mark = marks.get(key);
        const color = mark?.ownerId ? puzzlerSeatColor(seats, mark.ownerId) : undefined;
        const tokens = mark?.tokens ?? [];
        const columns = Math.max(1, Math.ceil(Math.sqrt(tokens.length)));
        const hasTerrain = Boolean(mark?.terrain);
        const symbol = mark?.ownerId ? puzzlerSeatSymbol(seats, mark.ownerId) : undefined;
        return (
          <g key={key} transform={`translate(${column} ${row})`} data-highlight={mark?.highlight || undefined}>
            {mark && (
              <title>
                {[
                  axisLabel(column) + (row + 1),
                  mark.terrain,
                  mark.label,
                  mark.ownerId ? puzzlerSeatName(seats, mark.ownerId, playerLabels) : null,
                  ...tokens.map((t) =>
                    [puzzlerSeatName(seats, t.playerId, playerLabels), t.label]
                      .filter(Boolean)
                      .join(" "),
                  ),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </title>
            )}
            <rect
              x="0.035"
              y="0.035"
              width="0.93"
              height="0.93"
              rx="0.08"
              fill={
                color ??
                (mark?.terrain === "barrier"
                  ? "#777380"
                  : mark?.terrain === "goal"
                    ? "#6b5023"
                    : "#23222d")
              }
              stroke={mark?.highlight ? "#fff3bd" : "rgba(190,183,215,0.48)"}
              strokeWidth={mark?.highlight ? 0.085 : 0.03}
            />
            {mark?.terrain === "barrier" && (
              <path
                d="M.07 .37 H.93 M.07 .67 H.93 M.4 .08 V.37 M.68 .37 V.67 M.39 .67 V.92"
                fill="none"
                stroke="#25232b"
                strokeWidth="0.06"
              />
            )}
            {mark?.terrain === "goal" && (
              <path
                d="M.15 .29 L.5 .08 L.85 .29"
                fill="none"
                stroke="#ffe4a0"
                strokeWidth="0.06"
              />
            )}
            {color && symbol && (
              <text x="0.19" y="0.25" fontSize="0.22" textAnchor="middle" fill="#171520">
                {symbol}
              </text>
            )}
            {mark?.label && (
              <text
                x="0.5"
                y={tokens.length ? 0.18 : 0.55}
                textAnchor="middle"
                dominantBaseline="middle"
                fill={color ? "#100f17" : "#fff6de"}
                fontSize={Math.min(
                  tokens.length ? 0.23 : 0.4,
                  0.85 / Math.max(1, Array.from(mark.label).length),
                )}
              >
                {mark.label}
              </text>
            )}
            {tokens.map((token, i) => {
              const badge = token.label ?? puzzlerSeatSymbol(seats, token.playerId);
              const top = mark?.label || hasTerrain ? 0.28 : 0.06;
              const rowHeight = (1 - top - 0.03) / Math.ceil(tokens.length / columns);
              const x = ((i % columns) + 0.5) / columns;
              const y = top + (Math.floor(i / columns) + 0.5) * rowHeight;
              const radius = Math.min(0.44 / columns, rowHeight * 0.46);
              return (
                <g key={token.playerId}>
                  <circle
                    cx={x}
                    cy={y}
                    r={radius}
                    fill={puzzlerSeatColor(seats, token.playerId)}
                    stroke="#16131c"
                    strokeWidth="0.04"
                  />
                  <text
                    x={x}
                    y={y}
                    dy="0.03"
                    fontSize={Math.min(
                      radius * 1.15,
                      (radius * 2.4) / Math.max(1, Array.from(badge).length),
                    )}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fill="#15121c"
                    fontWeight="700"
                  >
                    {badge}
                  </text>
                </g>
              );
            })}
            {mark?.highlight && (
              <rect
                x="0.1"
                y="0.1"
                width="0.8"
                height="0.8"
                rx="0.04"
                fill="none"
                stroke="#17131e"
                strokeWidth="0.035"
                strokeDasharray="0.11 0.075"
              />
            )}
          </g>
        );
      })}
    </svg>
  );
}

function ZonesBoard({
  block,
  seats,
  playerLabels,
  compact,
  progress,
}: {
  block: Extract<SceneBlock, { kind: "zones" }>;
  seats: readonly PuzzlerCastMember[];
  playerLabels?: readonly ScenePlayerLabel[];
  compact: boolean;
  progress: number;
}) {
  const perPage = compact ? 4 : 6;
  const pages = chunkList(block.zones, perPage);
  const currentIndex = pageIndexFor(pages.length, progress);
  const visible = pages[currentIndex] ?? [];
  const columns = visible.length === 1 ? 1 : compact ? 1 : visible.length <= 2 ? 2 : Math.min(3, visible.length);

  return (
    <div
      data-scene-zones="true"
      role="group"
      aria-label="Game zones"
      className="flex h-full min-h-0 w-full min-w-0 flex-col justify-center gap-1.5 overflow-hidden"
    >
      <div
        className="grid min-h-0 flex-1 content-center gap-1.5 overflow-hidden"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {visible.map((zone, zoneIndex) => (
          <section
            key={`${zone.label}-${zoneIndex}`}
            className="flex min-h-0 min-w-0 flex-col gap-1 overflow-hidden rounded-lg border-l-[3px] px-2.5 py-1.5"
            style={{
              borderLeftColor: zone.emphasis ? "#f1ca83" : "#7e788d",
              background: zone.emphasis ? "rgba(63,50,31,0.92)" : "rgba(25,24,36,0.9)",
            }}
          >
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="min-w-0 break-words text-xs font-semibold text-[#f7f4ee] [overflow-wrap:anywhere]">
                {zone.label}
              </h4>
              {(zone.value || zone.meter) && (
                <span className="shrink-0 text-xs font-semibold tabular-nums text-[#f0d69c]">
                  {zone.value ?? `${zone.meter!.value} / ${zone.meter!.target}`}
                </span>
              )}
            </div>
            {zone.meter && (
              <div className="h-1 w-full overflow-hidden rounded-full bg-white/15">
                <div
                  className="h-full rounded-full bg-[#f1ca83]"
                  style={{
                    width: `${Math.max(0, Math.min(100, (zone.meter.value / Math.max(1e-6, zone.meter.target)) * 100))}%`,
                  }}
                />
              </div>
            )}
            {zone.entries.length > 0 && (
              <div className="flex min-h-0 flex-col gap-0.5 overflow-hidden">
                {zone.entries.slice(0, compact ? 4 : 6).map((entry, entryIndex) => {
                  const seat = entry.playerId ? seats.find((s) => s.id === entry.playerId) : null;
                  const entryColor = entry.playerId
                    ? puzzlerSeatColor(seats, entry.playerId)
                    : "#ebe6dc";
                  const label = [
                    entry.playerId ? puzzlerSeatName(seats, entry.playerId, playerLabels) : null,
                    entry.label.trim() || null,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div
                      key={entryIndex}
                      className="flex min-w-0 items-center justify-between gap-1.5 border-t border-white/5 pt-0.5 text-[11px] leading-snug"
                    >
                      <span className="flex min-w-0 items-center gap-1.5" style={{ color: entryColor }}>
                        {seat && (
                          <span
                            aria-hidden="true"
                            className="relative inline-block size-4 shrink-0 overflow-hidden rounded-full bg-[#33303c]"
                            style={{ boxShadow: `inset 0 0 0 1px ${entryColor}` }}
                          >
                            {seat.avatarUrl || seat.fullBodyReferenceUrl || seat.portraitCrop ? (
                              <HousePortrait source={seat} />
                            ) : (
                              <span className="flex h-full w-full items-center justify-center text-[9px]">
                                {puzzlerSeatSymbol(seats, seat.id)}
                              </span>
                            )}
                          </span>
                        )}
                        <span className="min-w-0 break-words [overflow-wrap:anywhere]">{label}</span>
                      </span>
                      {entry.value && (
                        <strong className="shrink-0 tabular-nums text-[#fff4d6]">{entry.value}</strong>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        ))}
      </div>
      {pages.length > 1 && (
        <div className="shrink-0 text-right text-[10px] tabular-nums text-white/55">
          {currentIndex + 1} / {pages.length}
        </div>
      )}
    </div>
  );
}

function TableBoard({
  block,
  compact,
  progress,
}: {
  block: Extract<SceneBlock, { kind: "table" }>;
  compact: boolean;
  progress: number;
}) {
  const rowsPerPage = compact ? 5 : 8;
  const pages = chunkList(block.rows, rowsPerPage);
  const currentIndex = pageIndexFor(pages.length, progress);
  const rows = pages[currentIndex] ?? [];
  const colTemplate = `repeat(${Math.max(1, block.columns.length)}, minmax(0, 1fr))`;

  return (
    <div
      data-scene-table="true"
      role="table"
      className="flex h-full min-h-0 w-full min-w-0 flex-col justify-center gap-1 overflow-hidden text-xs text-[#f7f4ee]"
    >
      <div
        role="row"
        className="grid shrink-0 gap-2 border-b border-white/15 pb-1 font-semibold text-[#efdaa7]"
        style={{ gridTemplateColumns: colTemplate }}
      >
        {block.columns.map((column, index) => (
          <span
            key={index}
            role="columnheader"
            className="min-w-0 break-words [overflow-wrap:anywhere]"
          >
            {column}
          </span>
        ))}
      </div>
      <div className="flex min-h-0 flex-col gap-1 overflow-hidden">
        {rows.map((row, rowIndex) => (
          <div
            key={rowIndex}
            role="row"
            className="grid gap-2 border-b border-white/5 pb-0.5 tabular-nums"
            style={{ gridTemplateColumns: colTemplate }}
          >
            {row.map((cell, cellIndex) => (
              <span
                key={cellIndex}
                role="cell"
                className="min-w-0 break-words [overflow-wrap:anywhere]"
              >
                {cell === null ? "—" : String(cell)}
              </span>
            ))}
          </div>
        ))}
      </div>
      {pages.length > 1 && (
        <div className="shrink-0 text-right text-[10px] tabular-nums text-white/55">
          {currentIndex + 1} / {pages.length}
        </div>
      )}
    </div>
  );
}

function InventoryBoard({
  block,
  seats,
  playerLabels,
  compact,
  progress,
}: {
  block: InventoryBlock;
  seats: readonly PuzzlerCastMember[];
  playerLabels?: readonly ScenePlayerLabel[];
  compact: boolean;
  progress: number;
}) {
  const ownersWithItems = block.owners.filter((owner) => owner.items.length > 0);
  const perPage = compact ? 3 : 6;
  const pages = chunkList(ownersWithItems, perPage);
  const currentIndex = pageIndexFor(pages.length, progress);
  const visible = pages[currentIndex] ?? [];
  const columns = compact ? 1 : Math.min(3, Math.max(1, visible.length));

  return (
    <div
      data-scene-inventory-panel="true"
      aria-label="Player inventories"
      className="flex min-h-0 w-full min-w-0 flex-col gap-1.5 overflow-hidden"
    >
      <div
        className="grid min-h-0 gap-1.5 overflow-hidden"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {visible.map((owner) => {
          const color = puzzlerSeatColor(seats, owner.playerId);
          const ownerName = puzzlerSeatName(seats, owner.playerId, playerLabels);
          return (
            <div
              key={owner.playerId}
              data-scene-inventory={owner.playerId}
              role="group"
              aria-label={`${ownerName} inventory`}
              className="flex min-h-0 min-w-0 flex-col gap-1 overflow-hidden rounded-md bg-[#11111a]/85 px-2 py-1.5"
              style={{ borderTop: `2px solid ${color}` }}
            >
              <div
                className="min-w-0 break-words text-[11px] font-semibold leading-tight [overflow-wrap:anywhere]"
                style={{ color }}
              >
                {ownerName}
              </div>
              <div className="flex flex-wrap items-center gap-1 overflow-hidden">
                {owner.items.map((item, idx) => (
                  <ItemChip key={idx} item={item} color={color} compact={compact} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {pages.length > 1 && (
        <div className="shrink-0 text-right text-[10px] tabular-nums text-white/55">
          {currentIndex + 1} / {pages.length}
        </div>
      )}
    </div>
  );
}

function TextBoard({
  block,
  compact,
  progress,
}: {
  block: Extract<SceneBlock, { kind: "text" }>;
  compact: boolean;
  progress: number;
}) {
  const pages = splitTextPages(block.text, compact ? 260 : 760);
  const currentIndex = pageIndexFor(pages.length, progress);
  const hasMultipleLines = (pages[currentIndex] ?? "").includes("\n");
  return (
    <div
      data-scene-block-text="true"
      className={`flex h-full min-h-0 w-full min-w-0 flex-col gap-1 overflow-hidden text-sm leading-relaxed text-[#f7f4ee] ${hasMultipleLines ? "justify-start" : "justify-center"}`}
    >
      <p className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
        {pages[currentIndex]}
      </p>
      {pages.length > 1 && (
        <div className="mt-auto shrink-0 text-right text-[10px] tabular-nums text-white/55">
          {currentIndex + 1} / {pages.length}
        </div>
      )}
    </div>
  );
}

export function PuzzlerSceneBlockView({
  block,
  seats,
  playerLabels,
  compact = false,
  progress = 0,
}: {
  block: SceneBlock;
  seats: readonly PuzzlerCastMember[];
  playerLabels?: readonly ScenePlayerLabel[];
  compact?: boolean;
  progress?: number;
}) {
  switch (block.kind) {
    case "svg":
      return <PuzzlerSvgBoard block={block} seats={seats} playerLabels={playerLabels} />;
    case "grid":
      return <GridBoard block={block} seats={seats} playerLabels={playerLabels} />;
    case "zones":
      return (
        <ZonesBoard
          block={block}
          seats={seats}
          playerLabels={playerLabels}
          compact={compact}
          progress={progress}
        />
      );
    case "table":
      return <TableBoard block={block} compact={compact} progress={progress} />;
    case "inventory":
      return (
        <InventoryBoard
          block={block}
          seats={seats}
          playerLabels={playerLabels}
          compact={compact}
          progress={progress}
        />
      );
    case "text":
      return <TextBoard block={block} compact={compact} progress={progress} />;
  }
}

function SeatLegendBar({
  seats,
  playerLabels,
  compact,
  progress,
}: {
  seats: readonly PuzzlerCastMember[];
  playerLabels?: readonly ScenePlayerLabel[];
  compact: boolean;
  progress: number;
}) {
  if (seats.length === 0) return null;
  const perPage = compact ? 6 : 8;
  const pages = chunkList(seats, perPage);
  const currentIndex = pageIndexFor(pages.length, progress);
  const visible = pages[currentIndex] ?? [];

  return (
    <div
      data-puzzler-seat-legend="true"
      aria-label="Seat legend"
      className="flex shrink-0 flex-wrap items-center gap-1.5 overflow-hidden border-t border-white/10 pt-2"
    >
      {visible.map((seat) => {
        const color = puzzlerSeatColor(seats, seat.id);
        const badge = puzzlerSeatBadge(seats, seat.id);
        const label = puzzlerSeatName(seats, seat.id, playerLabels);
        return (
          <span
            key={seat.id}
            data-seat-legend-item={seat.id}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[11px] leading-tight text-[#f7f4ee]"
            style={{ border: `1px solid ${color}` }}
          >
            <span className="shrink-0 font-mono font-bold tabular-nums" style={{ color }}>
              {badge}
            </span>
            <span className="min-w-0 truncate">{label}</span>
          </span>
        );
      })}
      {pages.length > 1 && (
        <span className="ml-auto shrink-0 text-[10px] tabular-nums text-white/55">
          {currentIndex + 1} / {pages.length}
        </span>
      )}
    </div>
  );
}

export interface PuzzlerBoardPanelProps {
  title?: string;
  actionBadge?: string;
  actionColor?: string;
  copy?: string;
  primaryBlock?: SceneBlock;
  secondaryBlock?: SceneBlock;
  inventory?: InventoryBlock;
  seats: readonly PuzzlerCastMember[];
  playerLabels?: readonly ScenePlayerLabel[];
  compact?: boolean;
  progress?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * Bounded House board container for Puzzler.
 * Strictly forbids scrollable containers (`overflow-hidden` only) across viewer, Studio, and video export.
 */
export function PuzzlerBoardPanel({
  title,
  actionBadge,
  actionColor = "#efdaa7",
  copy,
  primaryBlock,
  secondaryBlock,
  inventory,
  seats,
  playerLabels,
  compact = false,
  progress = 0,
  className = "",
  style,
}: PuzzlerBoardPanelProps) {
  const hasGraphicPrimary =
    primaryBlock?.kind === "svg" || primaryBlock?.kind === "grid";
  const effectiveSecondary =
    secondaryBlock && secondaryBlock !== primaryBlock && secondaryBlock !== inventory
      ? secondaryBlock
      : undefined;
  const copyPages = copy ? splitTextPages(copy, compact ? 180 : 280) : [];
  const copyPageIndex = pageIndexFor(copyPages.length, progress);

  return (
    <section
      data-puzzler-board-panel="true"
      data-puzzler-board-compact={compact ? "true" : undefined}
      aria-label={title ? `${title} board` : "Game board"}
      className={`flex h-full min-h-0 w-full min-w-0 flex-col gap-2 overflow-hidden rounded-2xl border-2 border-white/25 bg-[#0c0d16]/90 shadow-2xl backdrop-blur-sm ${compact ? "p-2.5" : "p-3.5"} ${className}`}
      style={style}
    >
      {(title || actionBadge) && (
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-1.5">
          {title && (
            <h3
              data-scene-title="true"
              className={`min-w-0 break-words font-semibold text-[#f7f4ee] [overflow-wrap:anywhere] ${compact ? "text-xs" : "text-sm"}`}
            >
              {title}
            </h3>
          )}
          {actionBadge && (
            <span
              data-scene-action="true"
              className="shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-tight"
              style={{ color: actionColor, borderColor: actionColor }}
            >
              {actionBadge}
            </span>
          )}
        </header>
      )}

      {copyPages.length > 0 && (
        <div
          data-scene-copy="true"
          className={`shrink-0 break-words text-[#f5f1e8] [overflow-wrap:anywhere] ${compact ? "text-xs leading-snug" : "text-sm leading-relaxed"}`}
        >
          {copyPages[copyPageIndex]}
          {copyPages.length > 1 && (
            <span className="ml-2 text-[10px] tabular-nums text-white/50">
              {copyPageIndex + 1}/{copyPages.length}
            </span>
          )}
        </div>
      )}

      {primaryBlock && (
        <div
          className={`flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden ${hasGraphicPrimary ? "rounded-xl bg-[#131422]/85 p-2" : ""}`}
        >
          <PuzzlerSceneBlockView
            block={primaryBlock}
            seats={seats}
            playerLabels={playerLabels}
            compact={compact}
            progress={progress}
          />
        </div>
      )}

      {hasGraphicPrimary && seats.length > 0 && (
        <SeatLegendBar
          seats={seats}
          playerLabels={playerLabels}
          compact={compact}
          progress={progress}
        />
      )}

      {effectiveSecondary && (
        <div
          data-scene-context="true"
          className="shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/35 px-2.5 py-1.5"
        >
          <PuzzlerSceneBlockView
            block={effectiveSecondary}
            seats={seats}
            playerLabels={playerLabels}
            compact
            progress={progress}
          />
        </div>
      )}

      {inventory && inventory.owners.some((owner) => owner.items.length > 0) && (
        <div className="shrink-0 overflow-hidden">
          <InventoryBoard
            block={inventory}
            seats={seats}
            playerLabels={playerLabels}
            compact={compact}
            progress={progress}
          />
        </div>
      )}
    </section>
  );
}
