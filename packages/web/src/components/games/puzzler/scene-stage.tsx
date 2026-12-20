/* eslint-disable @next/next/no-img-element -- The same frozen image bytes render in offline movies. */
import type { CSSProperties } from "react";
import type { SceneBlock, SceneCell, SceneSvgBlock } from "@influence/engine/competitions/scene";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import { HouseConversation, HousePortrait, type HouseConversationBox } from "../../watch/house-conversation";
import { HouseSpeechFrame } from "../../watch/house-speech-frame";
import { PuzzlerSvgBoard } from "./puzzler-svg-board";
import { boardSeatSymbol, conversationInventoryFontSize, conversationInventoryRowHeight, sampleScene, sceneGeometry, sceneInventoryCount, sceneName, type SceneDisplayBlock, type ScenePage, type SceneTimeline } from "./scene-timing";

const seatColors = ["#f0bd76", "#91bff5", "#c4a1ed", "#8ed6ad", "#f5a4ae", "#8ce0dd"];
const seatColor = (source: PuzzlerSource, playerId: string) => {
  const index = source.seats.findIndex(seat => seat.id === playerId);
  return seatColors[index % seatColors.length] ?? "#ded5c3";
};
const boxStyle = (box: HouseConversationBox): CSSProperties => ({ position: "absolute", ...box });
const frameText: CSSProperties = { color: "#f7f4ee", lineHeight: 1.4, overflowWrap: "anywhere", whiteSpace: "pre-wrap" };

function Shape({ cells, label, color, size }: { cells: readonly SceneCell[]; label: string; color: string; size: number }) {
  const width = Math.max(...cells.map(cell => cell.column)) + 1;
  const height = Math.max(...cells.map(cell => cell.row)) + 1;
  return <svg width={size} height={size} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
    {cells.map(({ column, row }) => <rect key={`${column},${row}`} x={column + .07} y={row + .07} width={.86} height={.86} rx={.12} fill={color} />)}
  </svg>;
}

const suits: Record<string, string> = { red: "#e6959d", blue: "#a3c8f6", green: "#a3d7b0", yellow: "#efd790", black: "#bbbaca" };

type ItemsBlock = Extract<SceneDisplayBlock, { kind: "items" }>;

function ItemPill({ item, color, compact = false, shapeSize = 14 }: { item: ItemsBlock["items"][number]; color: string; compact?: boolean; shapeSize?: number }) {
  const card = item.appearance?.kind === "card" ? item.appearance : null;
  const cardColor = card ? suits[card.suit] ?? color : undefined;
  const count = sceneInventoryCount(item);
  return <span style={{ display: "inline-flex", alignItems: "center", gap: compact ? "0 2px" : 4, flexShrink: compact ? 0 : undefined,
    flexWrap: compact ? "wrap" : undefined, justifyContent: compact ? "center" : undefined, boxSizing: compact ? "border-box" : undefined,
    maxWidth: compact ? "100%" : undefined, padding: compact ? "0 2px" : "1px 4px", borderRadius: 5,
    boxShadow: compact && cardColor ? `inset 0 0 0 1px ${cardColor}` : undefined, background: "rgba(255,255,255,.09)", color: "#f7f4ee", minWidth: 0 }}>
    {item.appearance?.kind === "shape" && <Shape size={shapeSize} cells={item.appearance.cells} label={item.label} color={color} />}
    {card && !compact && <span role="img" aria-label={`${card.suit} card`} style={{ width: 10, height: 14, borderRadius: 2, border: `2px solid ${cardColor}`, flexShrink: 0 }} />}
    {item.appearance?.kind !== "shape" && <span aria-label={card && compact ? `${card.suit} ${item.label}` : undefined} style={{ overflowWrap: "anywhere" }}>{item.label}</span>}
    {count !== undefined && <span style={{ color: "#efdaa7", fontVariantNumeric: "tabular-nums" }}>{count}</span>}
  </span>;
}

function Items({ block, source }: { block: ItemsBlock; source: PuzzlerSource }) {
  const color = seatColor(source, block.playerId);
  const owner = sceneName(source, block.playerId);
  return <div data-scene-inventory={block.playerId} aria-label={`${owner} inventory`} style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, minWidth: 0, width: "100%", fontSize: 16, lineHeight: 1.4 }}>
    <span aria-label={owner} style={{ color, flexShrink: 0, fontWeight: 650, maxWidth: "34%", overflowWrap: "anywhere" }}>{block.ownerLabel}</span>
    {block.items.map((item, index) => <ItemPill key={index} item={item} color={color} />)}
  </div>;
}

function InventoryShelf({ inventory, source, box }: { inventory: NonNullable<ScenePage["playInventories"]>; source: PuzzlerSource; box: HouseConversationBox }) {
  const { columns, tileHeight, rowHeight, fontSize, owners } = inventory;
  return <footer aria-label="Player inventories" style={{ ...boxStyle(box), display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))`, gridAutoRows: tileHeight, gap: 4 }}>
    {owners.map(owner => {
      const color = seatColor(source, owner.playerId);
      return <div key={owner.playerId} data-scene-inventory={owner.playerId} role="group" aria-label={`${sceneName(source, owner.playerId)} inventory`}
        style={{ minWidth: 0, padding: "2px 4px", background: "rgba(17,17,26,.83)", borderTop: `2px solid ${color}`, borderRadius: 5,
          boxSizing: "border-box", fontSize, lineHeight: `${rowHeight}px`, textAlign: "center" }}>
        <div style={{ color, fontWeight: 650, overflowWrap: "anywhere" }}>{owner.ownerLabel}</div>
        {owner.rows.map((row, index) => <div key={index} style={{ height: rowHeight, display: "flex", alignItems: "center", justifyContent: "center", gap: 2 }}>
          {row.map((item, index) => <ItemPill key={index} item={item} color={color} compact shapeSize={Math.max(14, fontSize)} />)}
        </div>)}
      </div>;
    })}
  </footer>;
}

function axisLabel(index: number) {
  return index < 26 ? String.fromCharCode(65 + index) : "A" + String.fromCharCode(65 + index - 26);
}

function Grid({ block, source }: { block: Extract<SceneDisplayBlock, { kind: "grid" }>; source: PuzzlerSource }) {
  const marks = new Map(block.cells.map(cell => [`${cell.column},${cell.row}`, cell]));
  const gutter = block.coordinates ? .55 : .04;
  return <svg role="img" aria-label={`${block.width} by ${block.height} board`} data-scene-grid
    viewBox={`${-gutter} ${-gutter} ${block.width + gutter + .04} ${block.height + gutter + .04}`} width="100%" height="100%" style={{ display: "block" }}>
    {block.coordinates && <g textAnchor="middle" dominantBaseline="middle" fontSize=".33" fill="#f5eacf">
      {Array.from({length: block.width}, (_, i) => <text key={i} x={i + .5} y={-.22}>{axisLabel(i)}</text>)}
      {Array.from({length: block.height}, (_, i) => <text key={i} x={-.24} y={i + .51}>{i + 1}</text>)}
    </g>}
    {Array.from({ length: block.width * block.height }, (_, index) => {
      const column = index % block.width, row = Math.floor(index / block.width), key = `${column},${row}`;
      const mark = marks.get(key);
      const color = mark?.ownerId ? seatColor(source, mark.ownerId) : undefined;
      const tokens = mark?.tokens ?? [];
      const columns = Math.ceil(Math.sqrt(tokens.length));
      const hasTerrain = Boolean(mark?.terrain);
      const symbol = mark?.ownerId && boardSeatSymbol(source, mark.ownerId);
      return <g key={key} transform={`translate(${column} ${row})`} data-highlight={mark?.highlight || undefined}>
        {mark && <title>{[axisLabel(column) + (row + 1), mark.terrain, mark.label, mark.ownerId && sceneName(source, mark.ownerId),
          ...tokens.map(t => [sceneName(source, t.playerId), t.label].filter(Boolean).join(" "))].filter(Boolean).join(" · ")}</title>}
        <rect x=".035" y=".035" width=".93" height=".93" rx=".08"
          fill={color ?? (mark?.terrain === "barrier" ? "#777380" : mark?.terrain === "goal" ? "#6b5023" : "#23222d")}
          stroke={mark?.highlight ? "#fff3bd" : "rgba(190,183,215,.50)"} strokeWidth={mark?.highlight ? .085 : .03} />
        {mark?.terrain === "barrier" && <path d="M.07 .37 H.93 M.07 .67 H.93 M.4 .08 V.37 M.68 .37 V.67 M.39 .67 V.92" fill="none" stroke="#25232b" strokeWidth=".06" />}
        {mark?.terrain === "goal" && <path d="M.15 .29 L.5 .08 L.85 .29" fill="none" stroke="#ffe4a0" strokeWidth=".06" />}
        {color && <text x=".19" y=".25" fontSize=".22" textAnchor="middle" fill="#171520">{symbol}</text>}
        {mark?.label && <text x=".5" y={tokens.length ? .18 : .55} textAnchor="middle" dominantBaseline="middle" fill={color ? "#100f17" : "#fff6de"}
          fontSize={Math.min(tokens.length ? .23 : .4, .85 / Math.max(1, Array.from(mark.label).length))}>{mark.label}</text>}
        {tokens.map((token, i) => {
          const badge = token.label ?? boardSeatSymbol(source, token.playerId);
          const top = mark?.label || hasTerrain ? .28 : .06;
          const rowHeight = (1 - top - .03) / Math.ceil(tokens.length / columns);
          const x = (i % columns + .5) / columns, y = top + (Math.floor(i / columns) + .5) * rowHeight;
          const radius = Math.min(.44 / columns, rowHeight * .46);
          return <g key={token.playerId}><circle cx={x} cy={y} r={radius} fill={seatColor(source, token.playerId)} stroke="#16131c" strokeWidth=".04" />
            <text x={x} y={y} dy=".03" fontSize={Math.min(radius * 1.15, radius * 2.4 / Math.max(1, Array.from(badge).length))}
              textAnchor="middle" dominantBaseline="middle" fill="#15121c" fontWeight="700">{badge}</text></g>;
        })}
        {mark?.highlight && <rect x=".1" y=".1" width=".8" height=".8" rx=".04" fill="none" stroke="#17131e" strokeWidth=".035" strokeDasharray=".11 .075" />}
      </g>;
    })}
  </svg>;
}

function ZonePortrait({ source, playerId, size }: { source: PuzzlerSource; playerId: string; size: number }) {
  const seat = source.seats.find(s => s.id === playerId);
  if (!seat) return null;
  return <span aria-hidden="true" style={{ display: "block", position: "relative", flex: "none", width: size, height: size,
    borderRadius: "50%", backgroundColor: "#33303c", boxShadow: `inset 0 0 0 1px ${seatColor(source, playerId)}` }}>
    {seat.avatarUrl || seat.fullBodyReferenceUrl || seat.portraitCrop ? <HousePortrait source={seat} /> : boardSeatSymbol(source, playerId)}
  </span>;
}

function asSvgBlock(block: SceneBlock | undefined): SceneSvgBlock | undefined {
  return block?.kind === "svg" ? block : undefined;
}

function Block({ block, source, fontSize, svgOverride, playerLabels }: {
  block: SceneDisplayBlock;
  source: PuzzlerSource;
  fontSize: number;
  svgOverride?: SceneSvgBlock;
  playerLabels?: { playerId: string; label: string }[];
}) {
  if (svgOverride) return <PuzzlerSvgBoard block={svgOverride} seats={source.seats} playerLabels={playerLabels} />;
  if (block.kind === "text") return <div data-scene-block-text style={{ ...frameText, fontSize }}>{block.text}</div>;
  if (block.kind === "grid") return <Grid block={block} source={source} />;
  if (block.kind === "zones") return <div data-scene-zones role="group" aria-label="Game board" style={{ display: "grid",
    gridTemplateColumns: `repeat(${block.columns}, minmax(0,1fr))`, alignContent: "center", gap: 6, height: "100%", minWidth: 0 }}>
    {block.cards.map((card, index) => <section key={index} style={{ alignSelf: "stretch", boxSizing: "border-box",
      borderLeft: `3px solid ${card.emphasis ? "#f1ca83" : "#868191"}`, padding: "4px 5px", borderRadius: 4,
      background: card.emphasis ? "rgba(57,46,31,.96)" : "rgba(29,28,39,.94)", fontSize: block.fontSize,
      lineHeight: `${Math.ceil(block.fontSize * 1.4)}px`, fontVariantNumeric: "tabular-nums" }}>
      {card.lines.map((line, i) => <div key={i} style={{ display: "flex", alignItems: "center", gap: 3, whiteSpace: "pre-wrap", overflowWrap: "anywhere",
        boxShadow: line.role === "entry" && i > 0 ? "0 -1px rgba(255,255,255,.07)" : undefined, color: line.role === "value" ? "#f0d69c" : line.playerId ? seatColor(source, line.playerId) : "#f6f3ef",
        background: line.meter ? `linear-gradient(to right, #f1ca83 ${Math.min(100, line.meter.value / line.meter.target * 100)}%, #585461 0) left bottom / 100% 2px no-repeat` : undefined,
        fontWeight: line.role === "entry" ? 400 : 650 }}>
        {line.playerId && (line.portrait ? <ZonePortrait source={source} playerId={line.playerId} size={block.fontSize + 2} />
          : <span style={{ width: block.fontSize + 2, flexShrink: 0 }} />)}
        <span style={{ flex: 1 }}>{line.text}</span>{line.amount && <strong style={{ color: "#fff4d6", whiteSpace: "nowrap" }}>{line.amount}</strong>}</div>)}
    </section>)}
  </div>;
  if (block.kind === "items") return <Items block={block} source={source} />;
  if (block.kind === "ranking") return <div data-scene-ranking style={{ ...frameText, fontSize: block.fontSize, display: "grid", gap: 4 }}>
    {block.rows.map(({ playerId, label, rank, selected }, index) => <div key={index} style={{ display: "grid", gridTemplateColumns: selected ? "1.7em minmax(0,1fr) 3.9em" : "1.7em minmax(0,1fr)", columnGap: 4, fontVariantNumeric: "tabular-nums" }}>
      <span style={{ color: "#efdaa7" }}>{rank}</span><span style={{ color: seatColor(source, playerId) }}>{label}</span>{selected && <span style={{ color: "#efdaa7", whiteSpace: "nowrap", fontSize: ".85em", alignSelf: "center" }}>Selected</span>}
    </div>)}
  </div>;
  if (block.kind === "table") {
    const rowStyle: CSSProperties = { display: "grid", gridTemplateColumns: block.widths.map(width => width + "px").join(" "), columnGap: 6 };
    return <div data-scene-table role="table" style={{ ...frameText, display: "grid", rowGap: 2, fontSize: block.fontSize,
      lineHeight: Math.ceil(block.fontSize * 1.4) + "px", fontVariantNumeric: "tabular-nums" }}>
      <div role="row" style={{ ...rowStyle, color: "#efdaa7", fontWeight: 600 }}>
        {block.columns.map((column, i) => <span role="columnheader" key={i}>{column}</span>)}
      </div>
      {block.rows.map((cells, i) => <div key={i} role="row" style={rowStyle}>
        {cells.map((cell, j) => <span role="cell" key={j}>{cell}</span>)}
      </div>)}
    </div>;
  }
  return <div data-scene-table role="table" style={{ ...frameText, fontSize, display: "grid", gap: 4, fontVariantNumeric: "tabular-nums" }}>
    {block.rows.map(({ label, value }, index) => <div key={index} role="row" style={{ display: "grid", gridTemplateColumns: "40% minmax(0,1fr)", columnGap: 4 }}>
      <span role="rowheader" style={{ color: "#efdaa7", minWidth: 0 }}>{label}</span><span role="cell" style={{ minWidth: 0 }}>{value}</span>
    </div>)}
  </div>;
}

/** An accepted scene, sampled from one shared timeline for Watch, Studio and exports. */
export function SceneStage({ timeline, elapsedMs }: { timeline: SceneTimeline; elapsedMs: number }) {
  const { page, index } = sampleScene(timeline, elapsedMs);
  const { source, width, height } = timeline;
  const moment = page && source.moments.find(candidate => candidate.id === page.momentId);
  if (!page || !moment) return null;
  const { scene, speech } = moment;
  const g = sceneGeometry(width, height, moment, source, page.participantInventoryHeight, page.playInventories?.height);
  const actor = page.focusId ? source.seats.find(seat => seat.id === page.focusId) : null;
  const background = source.assets?.find(asset => asset.id === scene.backgroundAssetId);
  const rawPrimarySvg = scene.kind === "play" ? asSvgBlock(scene.main) : scene.kind === "results" ? asSvgBlock(scene.details) : undefined;
  const rawContextSvg = scene.kind !== "results" ? asSvgBlock(scene.context) : undefined;
  return <div data-puzzler-frame data-scene-kind={scene.kind} data-scene-id={moment.id} data-page-index={index}
    style={{ position: "relative", width, height, color: "#f7f4ee", background: "#090911", fontFamily: "HousePuzzlerInterV2, sans-serif" }}>
    {background && <img src={background.url} alt="" data-scene-background style={{ position: "absolute", inset: 0, width, height, objectFit: "cover" }} />}
    {background && <div aria-hidden="true" style={{ position: "absolute", inset: 0, background: "linear-gradient(125deg,rgba(8,8,16,.90),rgba(10,9,20,.75))" }} />}
    {g.playHeader && page.playTitle && <header data-scene-title data-play-title style={{...boxStyle(g.playHeader), ...frameText, fontSize: g.fontSize, fontWeight: 650}}>{page.playTitle}</header>}
    <header data-scene-title style={{ ...boxStyle(g.header), ...frameText, fontSize: g.fontSize, fontWeight: 650,
      ...(actor && page.playTitle && {color: seatColor(source, actor.id)}) }}>{page.title}</header>
    {scene.kind === "conversation" && speech && g.conversation ? <HouseConversation layout={g.conversation}
      participants={speech.participants.map(id => {
        const seat = source.seats.find(seat => seat.id === id);
        if (!seat) throw new Error("Accepted speaker is missing from the frozen cast");
        return { id, name: seat.name, color: seatColor(source, id), portrait: seat };
      })}
      speakerId={speech.speakerId} previousSpeakerId={speech.previousSpeakerId} elapsedMs={Math.max(0, elapsedMs - page.momentStartMs)}
      text={page.text} caption={page.caption ?? ""} renderLabel={participant => page.names[participant.id] ?? participant.name}
      context={page.context && <div data-scene-context style={boxStyle(g.conversation.context)}><Block block={page.context} source={source} fontSize={16} svgOverride={rawContextSvg} playerLabels={scene.playerLabels} /></div>}
      renderParticipantDetails={({ id, name, color }, box) => {
        const inventory = page.participantInventories?.find(owner => owner.playerId === id);
        const badge = page.playerBadges?.[id];
        const nameBox = g.conversation!.seats[speech.participants.indexOf(id)]!.name;
        return <>
          {badge && <div style={{ position: "absolute", left: nameBox.left, width: nameBox.width, top: nameBox.top - 24, textAlign: "center", lineHeight: "18px" }}>
            <span data-scene-player-label style={{ display: "inline-block", fontSize: 12, fontWeight: 650, lineHeight: "16px", color, backgroundColor: "#14131b", border: "1px solid currentColor", borderRadius: 6, padding: "0 3px" }}>{badge}</span>
          </div>}
          {inventory && <div data-scene-inventory={id} role="group" aria-label={`${name} inventory`} style={{ ...boxStyle(box), fontSize: conversationInventoryFontSize, lineHeight: "14px" }}>
          {inventory.rows.map((row, index) => <div key={index} style={{ height: conversationInventoryRowHeight, display: "flex", alignItems: "center", justifyContent: "center", gap: 2 }}>
            {row.map((item, index) => <ItemPill key={index} item={item} color={color} compact />)}
          </div>)}
          </div>}
        </>;
      }}
    /> : page.board && g.board ? <>
      <div style={boxStyle(g.board.grid)}><Block block={page.board} source={source} fontSize={g.fontSize} playerLabels={scene.playerLabels} /></div>
      {actor && g.board.portrait && <aside aria-label={actor.name} style={boxStyle(g.board.portrait)}><HousePortrait source={actor} /></aside>}
      <div data-scene-action style={{ ...boxStyle(g.board.action), ...frameText, fontSize: g.fontSize }}>
        <span style={{ color: actor ? seatColor(source, actor.id) : "#efdaa7", border: "1px solid currentColor", borderRadius: 999, padding: "0 6px" }}>{page.kicker}</span>
      </div>
      {page.text && <div data-scene-copy style={{ ...boxStyle(g.board.copy), ...frameText, fontSize: g.fontSize, fontWeight: 550 }}>{page.text}</div>}
      {page.context && <div data-scene-context style={boxStyle(g.board.detail)}><Block block={page.context} source={source} fontSize={g.board.detailFont} svgOverride={rawContextSvg ?? rawPrimarySvg} playerLabels={scene.playerLabels} /></div>}
    </> : <>
      {page.context && g.context && <div data-scene-context style={boxStyle(g.context)}><Block block={page.context} source={source} fontSize={16} svgOverride={rawContextSvg} playerLabels={scene.playerLabels} /></div>}
      {actor && g.art && <aside data-scene-fullbody aria-label={actor.name} style={boxStyle(g.art)}><HousePortrait source={actor} body /></aside>}
      <HouseSpeechFrame style={{ ...boxStyle(g.primary), padding: g.inset, boxSizing: "border-box" }}>
        <div data-scene-action style={{ fontSize: g.fontSize, lineHeight: 1.4, marginBottom: 8, flexShrink: 0, ...frameText }}>
          <span style={{ color: actor ? seatColor(source, actor.id) : "#efdaa7", border: "1px solid currentColor", borderRadius: 999, padding: "0 8px" }}>{page.kicker}</span>
        </div>
        {page.text && <div data-scene-copy style={{ ...frameText, fontSize: g.fontSize }}>{page.text}</div>}
        {page.primary && <div style={{ flex: 1, minHeight: 0, marginTop: page.text ? 4 : 0 }}><Block block={page.primary} source={source} fontSize={g.fontSize} svgOverride={rawPrimarySvg ?? (!g.context ? rawContextSvg : undefined)} playerLabels={scene.playerLabels} /></div>}
      </HouseSpeechFrame>
    </>}
    {page.playInventories && <InventoryShelf box={g.footer} inventory={page.playInventories} source={source} />}
  </div>;
}
