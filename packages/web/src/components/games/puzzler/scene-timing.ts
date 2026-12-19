import type { SceneBlock, SceneMoment, SceneRecipe, SceneSpeech } from "@influence/engine/competitions/scene";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import { paginateSpeech } from "../../../app/games/[slug]/components/speech-pages";
import { fitBubbleText } from "../../watch/bubble-typography";
import { houseConversationLayout, type HouseConversationBox } from "../../watch/house-conversation";
import { visualSpeechReadingMs } from "@influence/engine/visual-speech";

const framesPerSecond = 30;
const framesToMs = (frame: number) => (frame * 1000) / framesPerSecond;
const msToFrames = (ms: number) => Math.max(1, Math.ceil((ms * framesPerSecond) / 1000));
const lineHeight = 1.4;
const rowGap = 4;
const tableRowGap = 2;
export const conversationInventoryRowHeight = 28;
export const conversationInventoryFontSize = 12;

type Inventory = Extract<SceneBlock, { kind: "inventory" }>;
type Item = Inventory["owners"][number]["items"][number];
export function sceneInventoryCount(item: Item): string | undefined {
  if (item.count === undefined) return;
  return item.appearance?.kind === "card" ? `×${item.count}` : String(item.count);
}
interface ParticipantInventory { playerId: string; rows: Item[][] }
interface PlayInventories {
  columns: number;
  fontSize: number;
  rowHeight: number;
  tileHeight: number;
  height: number;
  owners: (ParticipantInventory & { ownerLabel: string })[];
}

type Zones = Extract<SceneBlock, { kind: "zones" }>;
type ZoneLine = { text: string; role: "label" | "value" | "entry"; playerId?: string; amount?: string; portrait?: boolean; meter?: { value: number; target: number } };
export type DisplayZones = { kind: "zones"; columns: number; fontSize: number;
  cards: { emphasis: boolean; lines: ZoneLine[] }[] };
type Board = Extract<SceneBlock, { kind: "grid" | "zones" }>;

export type SceneDisplayBlock =
  | DisplayZones
  | { kind: "text"; text: string }
  | Extract<SceneBlock, { kind: "grid" }>
  | { kind: "items"; playerId: string; ownerLabel: string; items: Item[] }
  | { kind: "table"; columns: string[]; widths: number[]; rows: string[][]; fontSize: number }
  | { kind: "rows"; rows: { label: string; value: string }[] }
  | { kind: "ranking"; fontSize: number; rows: { playerId: string; label: string; rank: number; selected: boolean }[] };

export interface SceneAudioRecording {
  durationMs: number;
}

export type TimedSceneSpeech = SceneSpeech & {
  recordingDurationMs?: number;
  recording?: SceneAudioRecording;
};

export type TimedSceneMoment = Omit<SceneMoment, "speech"> & {
  speech?: TimedSceneSpeech;
  recordingDurationMs?: number;
  recording?: SceneAudioRecording;
};

export type TimedPuzzlerSource = Omit<PuzzlerSource, "moments"> & {
  moments: readonly TimedSceneMoment[];
};

export interface SceneTimelineOptions {
  /** Optional audio duration (ms) per moment (ID map or resolver), driving beat length directly instead of text reading time. */
  recordingDurationMs?: Readonly<Record<string, number>> | ((moment: TimedSceneMoment) => number | undefined);
}

export interface ScenePage {
  momentId: string;
  title: string;
  playTitle?: string;
  text: string;
  focusId: string | null;
  startMs: number;
  endMs: number;
  recordingDurationMs?: number;
  primary?: SceneDisplayBlock;
  context?: SceneDisplayBlock;
  board?: Extract<SceneDisplayBlock, { kind: "grid" | "zones" }>;
  playInventories?: PlayInventories;
  participantInventories?: ParticipantInventory[];
  participantInventoryHeight: number;
  caption?: string;
  kicker?: string;
  names: Record<string, string>;
  playerBadges?: Record<string, string>;
  momentStartMs: number;
}

export interface SceneTimeline {
  width: number;
  height: number;
  pages: ScenePage[];
  durationMs: number;
  source: PuzzlerSource;
}

/** Text fitting stays deterministic on a cold render and at arbitrary seek positions. */
const characterAdvance = (letter: string) => "ilI.,'!:;| ".includes(letter) ? .32 : "MW@%&".includes(letter) ? .95 : letter.codePointAt(0)! > 255 ? 1 : .65;

function sceneTextHeight(text: string, width: number, fontSize: number): number {
  const limit = Math.max(1, width / fontSize);
  return text.split("\n").reduce((sum, line) => {
    let lines = 1, used = 0;
    for (const [index, word] of line.split(" ").entries()) {
      const letters = Array.from(word), size = letters.reduce((total, letter) => total + characterAdvance(letter), 0);
      const space = index ? .32 : 0;
      if (used && used + space + size > limit) { lines++; used = 0; }
      else used += space;
      for (const letter of letters) {
        const units = characterAdvance(letter);
        if (used && used + units > limit) { lines++; used = 0; }
        used += units;
      }
    }
    return sum + lines;
  }, 0) * fontSize * lineHeight;
}

export function sceneTextPages(text: string, width: number, height: number, fontSize: number): string[] {
  return fitBubbleText(text, { width: Math.max(width, fontSize), height: Math.max(height, fontSize * lineHeight), chrome: 0,
    padding: 0, maxFont: fontSize, minFont: fontSize }, sceneTextHeight).pages;
}

const seatSymbols = ["●", "■", "▲", "◆", "✚", "✦", "⬟", "✳", "◐", "⊙", "⊞", "≋"];
export function boardSeatSymbol(source: PuzzlerSource, playerId: string) {
  const index = source.seats.findIndex(seat => seat.id === playerId);
  return seatSymbols[index] ?? String(index + 1);
}

export function sceneName(source: PuzzlerSource, id: string, scene?: SceneRecipe): string {
  const name = source.seats.find(seat => seat.id === id)?.name ?? id;
  const assignment = scene?.playerLabels?.find(entry => entry.playerId === id);
  return assignment ? `${name} · ${assignment.label}` : name;
}

/** Actor, role and action already have their own places in the picture. */
function playTitle(source: PuzzlerSource, scene: SceneRecipe) {
  if (scene.kind !== "play" || !scene.actorId) return;
  const actor = sceneName(source, scene.actorId, scene);
  const label = scene.playerLabels?.find(entry => entry.playerId === scene.actorId)?.label;
  const title = scene.title.trim();
  const repeated = [actor, sceneName(source, scene.actorId), label, scene.action, scene.text]
    .some(value => value?.trim().toLowerCase() === title.toLowerCase());
  return !title || repeated ? undefined : title;
}

export function sceneMomentLabel(moment: SceneMoment, source: PuzzlerSource): string {
  if (moment.speech) return `${sceneName(source, moment.speech.speakerId, moment.scene)} · ${sceneConversationCaption(moment, source)}`;
  if (moment.scene.kind === "play") return moment.scene.actorId ? `${sceneName(source, moment.scene.actorId, moment.scene)} · ${moment.scene.action}` : moment.scene.action;
  return moment.scene.kind === "results" ? "Results" : moment.scene.kind === "rules" ? "Rules" : moment.scene.title;
}

export function sceneConversationCaption(moment: SceneMoment, source: PuzzlerSource): string {
  const speech = moment.speech;
  if (!speech) return "";
  const recipient = speech.addressedPlayerId ? sceneName(source, speech.addressedPlayerId) : null;
  const reply = speech.replyToPlayerId && speech.replyToPlayerId !== speech.speakerId ? sceneName(source, speech.replyToPlayerId) : null;
  if (reply && reply === recipient) return `Reply to ${reply}`;
  if (recipient || reply) return [recipient && `To ${recipient}`, reply && `Reply to ${reply}`].filter(Boolean).join(" · ");
  return speech.channelKind === "lobby" ? "Lobby" : speech.channelKind === "whisper" ? "Whisper" : "Group conversation";
}

function sceneSlots(moment: SceneMoment) {
  const scene = moment.scene;
  if (scene.kind !== "conversation" && scene.kind !== "play") return { context: scene.kind === "rules" ? scene.context : undefined };
  const main = scene.kind === "play" ? scene.main : undefined;
  const inventory = scene.inventory ?? (scene.context?.kind === "inventory" ? scene.context : main?.kind === "inventory" ? main : undefined);
  const context = scene.context === inventory ? undefined : scene.context;
  const isBoard = (block?: SceneBlock): block is Board => block?.kind === "grid" || block?.kind === "zones";
  const board = scene.kind === "play" ? isBoard(main) ? main : isBoard(context) ? context : undefined : undefined;
  const allowed = moment.speech?.participants;
  return {
    board,
    context: context === board ? undefined : context,
    main: main === board || main === inventory ? undefined : main,
    inventory: inventory && allowed ? { ...inventory, owners: inventory.owners.filter(owner => allowed.includes(owner.playerId)) } : inventory,
  };
}

function boardOwnerName(source: PuzzlerSource, id: string, moment: SceneMoment, withLabel: boolean) {
  const slots = sceneSlots(moment);
  const grid = slots.board ?? slots.context;
  const name = sceneName(source, id, withLabel ? moment.scene : undefined);
  return grid?.kind === "grid" && grid.coordinates && grid.cells.some(cell => cell.ownerId || cell.tokens?.some(token => !token.label)) ? boardSeatSymbol(source, id) + " " + name : name;
}

const scenePadding = (width: number) => Math.max(8, Math.min(24, Math.floor(width * .02)));
const sceneGap = (width: number) => width < 600 ? 8 : 16;

function boardAspect(board: Board) {
  return board.kind === "grid" ? board.width / board.height : 1.15;
}

function fullWidthZones(slots: ReturnType<typeof sceneSlots>) {
  return slots.board?.kind === "zones" && !slots.context && !slots.main;
}

function boardSidebar(width: number, height: number, moment: SceneMoment) {
  const board = sceneSlots(moment).board;
  if (board?.kind !== "grid" || width < 560 || width <= height * 1.15) return;
  const padding = scenePadding(width), gap = sceneGap(width);
  const inner = width - padding * 2;
  const gridWidth = Math.floor(Math.min(inner * .55, Math.max(inner * .34, (height - padding * 2) * boardAspect(board))));
  return { left: padding + gridWidth + gap, width: inner - gridWidth - gap };
}

function boardPlayGeometry(area: HouseConversationBox, moment: SceneMoment, source: PuzzlerSource, gap: number, fontSize: number, sidebar: ReturnType<typeof boardSidebar>, inventoryHeight: number) {
  const { scene } = moment;
  const slots = sceneSlots(moment);
  if (scene.kind !== "play" || !slots.board) return;
  // A market or route comparison without a second visual gets the width of the table.
  // Hands sit below it, so fitting five inventories never extends a move just to rotate owners.
  if (fullWidthZones(slots)) {
    const line = Math.ceil(fontSize * lineHeight);
    const actionTextWidth = Math.ceil(Array.from(scene.action).reduce((w, c) => w + characterAdvance(c), 0) * fontSize);
    const actionWidth = Math.min(area.width * .68, actionTextWidth + 28);
    const headerWidth = area.width - actionWidth - gap;
    const title = scene.actorId ? sceneName(source, scene.actorId, scene) : scene.title;
    const head = Math.max(line, Math.min(line * 2, sceneTextHeight(title, headerWidth, fontSize)));
    const header = { ...area, width: headerWidth, height: head };
    const action = { left: area.left + headerWidth + gap, top: area.top, width: actionWidth, height: head };
    const copyHeight = scene.text ? Math.min(Math.max(line, Math.floor(area.height * .24)), sceneTextHeight(scene.text, area.width, fontSize)) : 0;
    const copy = { left: area.left, top: area.top + head + gap, width: area.width, height: copyHeight };
    const gridTop = copy.top + (copyHeight ? copyHeight + gap : 0);
    const grid = { left: area.left, top: gridTop, width: area.width, height: area.top + area.height - gridTop };
    return { grid, header, action, portrait: null, copy, detail: grid, detailFont: fontSize, shelf: null };
  }
  const aspect = boardAspect(slots.board);
  const stacked = area.height > area.width * 1.15;
  const titleLine = Math.ceil(fontSize * lineHeight);
  const { top, height } = area;
  const gridWidth = stacked ? area.width : Math.floor(Math.min(area.width * .55, Math.max(area.width * .34, height * aspect)));
  const gridHeight = stacked ? Math.floor(Math.min(height * .55, gridWidth / aspect)) : height;
  const grid = { left: area.left, top, width: sidebar ? sidebar.left - area.left - gap : gridWidth, height: gridHeight };
  const panel = sidebar ? { ...sidebar, top, height: height - (inventoryHeight ? inventoryHeight + gap : 0) } : stacked ? { left: area.left, top: top + gridHeight + gap, width: area.width, height: height - gridHeight - gap }
    : { left: area.left + gridWidth + gap, top, width: area.width - gridWidth - gap, height };
  const detailBlock = slots.context ?? slots.main;
  const detailFont = Math.max(14, Math.round(fontSize * .76));
  const actor = source.seats.find(seat => seat.id === scene.actorId);
  const hasArt = actor && (actor.avatarUrl || actor.portraitCrop || actor.headPosition || actor.fullBodyReferenceUrl);
  const portraitSize = hasArt && panel.height >= 155 && panel.width >= 195 ? Math.round(titleLine * 1.35) : 0;
  const title = actor ? sceneName(source, actor.id, scene) : scene.title;
  const naturalWidth = (text: string) => Math.ceil(Array.from(text).reduce((n, c) => n + characterAdvance(c), 0) * fontSize);
  const actionWidth = Math.min(panel.width * .58, naturalWidth(scene.action) + 24);
  const nameWidth = Math.min(naturalWidth(title) + 8, panel.width - actionWidth - gap - (portraitSize ? portraitSize + gap : 0));
  const titleRoom = Math.max(1, Math.floor(panel.height * .36 / titleLine)) * titleLine;
  const headerHeight = Math.min(titleRoom, Math.ceil(sceneTextHeight(title, nameWidth - 4, fontSize)));
  const head = Math.max(headerHeight, portraitSize);
  const available = panel.height - head - gap;
  const detailGap = scene.text && detailBlock ? gap : 0;
  const copyNatural = scene.text ? sceneTextHeight(scene.text, panel.width - 4, fontSize) : 0;
  const detailNatural = detailBlock?.kind === "text" ? sceneTextHeight(detailBlock.text, panel.width - 4, detailFont) : detailBlock ? available : 0;
  const room = available - detailGap;
  const detailHeight = Math.min(detailNatural, scene.text ? Math.max(detailFont * lineHeight, room - Math.min(copyNatural, Math.max(fontSize * lineHeight, room * .58))) : room);
  const copyHeight = Math.min(copyNatural, room - detailHeight);
  const topInset = Math.max(0, (room - copyHeight - detailHeight) / 2);
  const headTop = panel.top + topInset;
  const header = { left: panel.left + (portraitSize ? portraitSize + gap : 0), top: headTop + (head - headerHeight) / 2, width: nameWidth, height: headerHeight };
  const action = { left: header.left + header.width + gap, top: headTop + (head - titleLine) / 2, width: actionWidth, height: titleLine };
  const portrait = portraitSize ? { left: panel.left, top: headTop, width: portraitSize, height: portraitSize } : null;
  const copy = { left: panel.left, top: headTop + head + gap, width: panel.width, height: copyHeight };
  const detail = { left: panel.left, top: copy.top + copyHeight + detailGap, width: panel.width, height: detailHeight };
  const shelf = sidebar && inventoryHeight ? { left: sidebar.left, top: detail.top + detail.height + gap, width: sidebar.width, height: inventoryHeight } : null;
  return { grid, header, action, portrait, copy, detail, detailFont, shelf };
}

export function sceneGeometry(width: number, height: number, moment: SceneMoment, source: PuzzlerSource, participantInventoryHeight = 0, inventoryHeight = 0) {
  if (width < 240 || height < 200) throw new Error("Puzzler requires a picture of at least 240 by 200");
  const scene = moment.scene;
  const padding = scenePadding(width);
  const gap = sceneGap(width);
  const fontSize = Math.max(16, Math.min(28, Math.floor(height / 25), sceneSlots(moment).board ? Math.floor(width / 18) : 28));
  const inset = width < 600 ? 6 : 14;
  const slots = sceneSlots(moment);
  const headline = playTitle(source, scene);
  const titleHeight = headline ? Math.ceil(fontSize * lineHeight) : 0;
  // A board with a separate action panel can hold the heading above its
  // own column, leaving the actor, move, legend and inventory undisturbed.
  const aboveBoard = slots.board && !fullWidthZones(slots);
  const header = { left: padding, top: padding + (aboveBoard ? 0 : titleHeight), width: width - padding * 2, height: height < 360 ? 24 : 40 };
  const footer = { left: padding, top: height - padding - inventoryHeight, width: header.width, height: inventoryHeight };
  const sidebar = boardSidebar(width, height, moment);
  const top = header.top + header.height + gap;
  const body = { left: padding, top, width: header.width, height: (inventoryHeight && !sidebar ? footer.top - gap : height - padding) - top };
  const hasContext = Boolean(slots.context);
  const contextWidth = hasContext && scene.kind !== "conversation" && width >= 480 ? Math.min(Math.floor(body.width * .35), body.height) : 0;
  const context = contextWidth ? { left: body.left, top: body.top, width: contextWidth, height: body.height } : null;
  const actor = scene.kind === "play" && source.seats.find(seat => seat.id === scene.actorId);
  const artWidth = actor && (actor.fullBodyReferenceUrl || actor.avatarUrl) && width >= 760 && height >= 360 ? Math.floor(body.width * .20) : 0;
  const art = artWidth ? { left: context ? context.left + context.width + gap : body.left, top, width: artWidth, height: body.height } : null;
  const side = (context ? context.width + gap : 0) + (art ? art.width + gap : 0);
  const primary = { left: body.left + side, top, width: body.width - side, height: body.height };
  const conversation = moment.speech ? houseConversationLayout(width, height, moment.speech.participants.length, participantInventoryHeight) : null;
  if (conversation && (slots.context?.kind === "table" || slots.context?.kind === "text" || slots.context?.kind === "zones")) {
    const { bubble, context: slot, seats } = conversation;
    // Keep a short exchange together when one extra line can come from the
    // speaker portraits. Their names and hand positions stay anchored.
    const missing = Math.max(0, Math.ceil(conversation.fontSize * lineHeight * 3 - conversation.copy.height));
    const gained = Math.min(missing, Math.max(0, Math.floor(seats[0]!.portrait.width - 54)));
    if (gained) {
      bubble.height += gained;
      conversation.copy.height += gained;
      for (const { portrait } of seats) {
        portrait.top += gained;
        portrait.left += gained / 2;
        portrait.width -= gained;
        portrait.height -= gained;
      }
    }
    if (bubble.top > slot.top) {
      conversation.context = { ...slot, left: padding, width: width - padding * 2 };
    } else if (bubble.left >= slot.left + slot.width) {
      // A square board remains square. A score table or route key can use the
      // open strip beside the dialogue, ending above any portraits beneath it.
      const extra = Math.max(0, Math.min(Math.floor(width * .32) - slot.width, bubble.width - 175));
      const right = slot.left + slot.width + extra;
      const underneath = seats.some(({ portrait }) => portrait.left < right);
      conversation.context = { ...slot, width: slot.width + extra,
        height: (underneath ? seats[0]!.portrait.top - gap : height - padding) - slot.top };
      conversation.bubble = { ...bubble, left: bubble.left + extra, width: bubble.width - extra };
      conversation.copy.width -= extra;
      conversation.caption.width -= extra;
    }
  }
  const board = boardPlayGeometry({ left: padding, top: header.top, width: body.width, height: body.height + header.height + gap }, moment, source, gap, fontSize, sidebar, inventoryHeight);
  const playHeader = headline ? { left: padding, top: padding, width: header.width, height: titleHeight } : undefined;
  if (playHeader && aboveBoard && board) {
    playHeader.width = board.grid.width;
    board.grid.top += titleHeight;
    board.grid.height -= titleHeight;
  }
  return { padding, gap, fontSize, inset, playHeader, headline, header: board?.header ?? header, board, footer: board?.shelf ?? footer, primary, context, art, conversation, body };
}

function participantInventoryRows(items: Item[], width: number, fontSize = conversationInventoryFontSize, inlineCount = false): Item[][] {
  const rows: Item[][] = [];
  const gap = 2;
  const shapeSize = inlineCount ? Math.max(14, fontSize) : 14;
  const labelWidth = (label: string) => Array.from(label).reduce((sum, letter) => sum + characterAdvance(letter), 0) * fontSize;
  let row: Item[] = [], used = 0;
  for (const item of items) {
    const shape = item.appearance?.kind === "shape";
    const count = sceneInventoryCount(item);
    const inset = 2;
    const fixed = inset * 2 + (shape ? shapeSize : 0) + (count === undefined ? 0 : count.length * Math.max(8, fontSize * .7) + gap);
    // Conversation rows can stack a count beneath its label. Play shelves keep each row on one line.
    const labelRoom = width - (inlineCount ? fixed : inset * 2);
    const labels = shape || labelWidth(item.label) <= labelRoom
      ? [item.label] : sceneTextPages(item.label, labelRoom, fontSize * lineHeight, fontSize);
    for (const [index, label] of labels.entries()) {
      const itemWidth = Math.min(width, fixed + (shape ? 0 : labelWidth(label)));
      if (row.length && used + gap + itemWidth > width) { rows.push(row); row = []; used = 0; }
      used += (row.length ? gap : 0) + itemWidth;
      row.push({ ...item, label, appearance: index === 0 ? item.appearance : undefined,
        count: index === labels.length - 1 ? item.count : undefined });
    }
  }
  if (row.length) rows.push(row);
  return rows;
}

function prepareParticipantInventories(width: number, height: number, moment: SceneMoment): { height: number; pages: ParticipantInventory[][] } {
  if (!moment.speech) return { height: 0, pages: [] };
  const { participants } = moment.speech;
  const owners = sceneSlots(moment).inventory?.owners.filter(owner => owner.items.length) ?? [];
  if (!owners.length) return { height: 0, pages: [] };
  const context = sceneSlots(moment).context;
  const share = height >= 300 && (context?.kind === "table" || context?.kind === "text" || context?.kind === "zones") ? .25 : .18;
  const rowLimit = Math.max(1, Math.floor(Math.min(height * share, height - 172) / conversationInventoryRowHeight));
  function pack(reservedRows: number) {
    const layout = houseConversationLayout(width, height, participants.length, reservedRows * conversationInventoryRowHeight);
    return owners.map(({ playerId, items }) => ({ playerId, rows: participantInventoryRows(items, layout.seats[participants.indexOf(playerId)]!.details.width) }));
  }
  let rowsPerPage = rowLimit, packed = pack(rowLimit);
  const compactRows = Math.min(rowLimit, Math.max(...packed.map(owner => owner.rows.length)));
  if (compactRows < rowLimit) {
    const compact = pack(compactRows);
    if (compact.every(owner => owner.rows.length <= compactRows)) {
      rowsPerPage = compactRows;
      packed = compact;
    }
  }
  const count = Math.max(...packed.map(owner => Math.ceil(owner.rows.length / rowsPerPage)));
  return { height: rowsPerPage * conversationInventoryRowHeight, pages: Array.from({ length: count }, (_, index) => packed.map(owner => {
    const ownerPages = Math.ceil(owner.rows.length / rowsPerPage);
    const start = Math.floor(index * ownerPages / count) * rowsPerPage;
    return { ...owner, rows: owner.rows.slice(start, start + rowsPerPage) };
  })) };
}

/** Fit hands beside each other; only overflowing rows or seats need another page. */
function preparePlayInventories(moment: SceneMoment, source: PuzzlerSource, width: number, height: number): PlayInventories[] {
  if (moment.scene.kind !== "play") return [];
  const owners = sceneSlots(moment).inventory?.owners;
  if (!owners?.length) return [];
  const gap = 4; // Same spacing between the inventory tiles in the picture.
  const sidebar = boardSidebar(width, height, moment);
  const inner = sidebar?.width ?? width - 2 * scenePadding(width);
  const tileTarget = sidebar ? Math.min(195, Math.max(104, inner / 2 - gap)) : width < 480 ? 90 : 104;
  const maxColumns = Math.max(1, Math.floor((inner + gap) / (tileTarget + gap)));
  const columns = Math.ceil(owners.length / Math.ceil(owners.length / maxColumns));
  const tileWidth = (inner - (columns - 1) * gap) / columns;
  const fontSize = width < 480 ? 12 : width < 800 ? 14 : sidebar ? 18 : 16;
  const rowHeight = Math.ceil(fontSize * lineHeight);
  const minTile = rowHeight * 2 + 6;
  const { board, context } = sceneSlots(moment);
  const zoneShelf = board?.kind === "zones" && !context && width < 800 && height <= width;
  const shelfShare = height < 280 || sidebar ? .45 : zoneShelf ? .42 : height > width ? .40 : .30;
  const budget = Math.max(minTile, height * shelfShare);
  const tileRows = Math.min(Math.ceil(owners.length / columns), Math.max(1, Math.floor((budget + gap) / (minTile + gap))));
  const tileRoom = Math.floor((budget - gap * (tileRows - 1)) / tileRows);
  const names = owners.map(owner => boardOwnerName(source, owner.playerId, moment, true));
  const nameLines = Math.max(...names.map(name => Math.ceil(sceneTextHeight(name, tileWidth - 12, fontSize) / rowHeight)));
  const nameHeight = Math.min(nameLines, Math.max(1, Math.floor((tileRoom - 6) / rowHeight) - 1)) * rowHeight;
  const maxRows = Math.max(1, Math.floor((tileRoom - nameHeight - 6) / rowHeight));
  const hands = owners.map((owner, index) => ({
    playerId: owner.playerId,
    names: sceneTextPages(names[index]!, tileWidth - 8, nameHeight, fontSize),
    rows: participantInventoryRows(owner.items, tileWidth - 8, fontSize, true),
  }));
  const rowsPerTile = Math.max(1, Math.min(maxRows, Math.max(...hands.map(hand => hand.rows.length))));
  const tileHeight = nameHeight + 6 + rowsPerTile * rowHeight;
  const slots = tileRows * columns;
  const pages: PlayInventories[] = [];
  for (let first = 0; first < hands.length; first += slots) {
    const group = hands.slice(first, first + slots);
    const count = Math.max(...group.map(owner => Math.max(owner.names.length, Math.ceil(owner.rows.length / rowsPerTile))));
    for (let index = 0; index < count; index++) {
      pages.push({ columns, fontSize, rowHeight, tileHeight, height: tileRows * tileHeight + gap * (tileRows - 1),
        owners: group.map(({ playerId, names, rows }) => {
          const start = Math.floor(index * Math.ceil(rows.length / rowsPerTile) / count) * rowsPerTile;
          return { playerId, ownerLabel: names[Math.floor(index * names.length / count)]!, rows: rows.slice(start, start + rowsPerTile) };
        }) });
    }
  }
  return pages;
}

function inventoryPages(inventory: Inventory, width: number, source: PuzzlerSource, scene: SceneRecipe): Extract<SceneDisplayBlock, { kind: "items" }>[] {
  return inventory.owners.flatMap(owner => {
    const groups: Item[][] = [];
    const name = sceneName(source, owner.playerId, scene);
    const titleWidth = Math.min(width * .34, Math.max(48, name.length * 10 + 6));
    const names = sceneTextPages(name, titleWidth, 16 * lineHeight, 16);
    const maxItemWidth = width - titleWidth - 8;
    let items: Item[] = [], used = 0;
    for (const item of owner.items) {
      const count = sceneInventoryCount(item);
      const fixedWidth = 15 + (item.appearance ? 18 : 0) + (count === undefined ? 0 : count.length * 11 + 4);
      const itemWidth = Math.min(maxItemWidth, fixedWidth + (item.appearance?.kind === "shape" ? 0 : item.label.length * 10));
      if (used && used + itemWidth > maxItemWidth) { groups.push(items); items = []; used = 0; }
      const labels = item.appearance?.kind === "shape" ? [item.label] : sceneTextPages(item.label, maxItemWidth - fixedWidth, 16 * lineHeight, 16);
      items.push({ ...item, label: labels[0] ?? item.label });
      if (labels.length > 1) {
        groups.push(items);
        for (const label of labels.slice(1)) groups.push([{ ...item, label }]);
        items = [];
        used = 0;
      } else used += itemWidth;
    }
    if (items.length) groups.push(items);
    if (!groups.length) return [];
    const count = Math.max(names.length, groups.length);
    return Array.from({ length: count }, (_, index) => ({ kind: "items", playerId: owner.playerId,
      ownerLabel: names[Math.floor(index * names.length / count)]!, items: groups[Math.floor(index * groups.length / count)]! }));
  });
}

/** Use comparable columns when a complete header and at least one record fit.
 * Exceptional wide records and tiny picture slots use the paged field/value layout. */
function tablePages(block: Extract<SceneBlock, { kind: "table" }>, box: HouseConversationBox, baseSize: number): SceneDisplayBlock[] | undefined {
  let fontSize = Math.max(14, Math.min(box.height < 160 ? 14 : 20, baseSize));
  const gap = 6;
  const innerWidth = Math.floor(box.width - gap * (block.columns.length - 1));
  const display = (value: string | number | null) => value === null ? "—" : String(value);
  const units = (text: string) => Array.from(text).reduce((sum, c) => sum + characterAdvance(c), 0);
  const headerWords = block.columns.map(heading => Math.max(1, ...heading.split(/\s+/u).map(units)));
  const minimumWidths = () => headerWords.map(word => Math.ceil(Math.max(1.5, word) * fontSize) + 3);
  let widths = minimumWidths();
  while (widths.reduce((sum, w) => sum + w, 0) > innerWidth) {
    if (fontSize === 14) return;
    fontSize--;
    widths = minimumWidths();
  }
  // Protect the longest header word in each column before sharing the rest
  // with long names or data. At the reading floor, use the field/value layout.
  const weights = block.columns.map((heading, i) => block.rows.reduce((max, row) =>
    Math.max(max, units(display(row[i]!))), Math.max(1, units(heading))));
  const weight = weights.reduce((sum, w) => sum + w, 0);
  const leftover = innerWidth - widths.reduce((sum, w) => sum + w, 0);
  widths = widths.map((min, i) => min + Math.floor(leftover * weights[i]! / weight));
  widths[widths.length - 1]! += innerWidth - widths.reduce((sum, w) => sum + w, 0);
  const line = Math.ceil(fontSize * lineHeight);
  function fitRow(values: string[]) {
    const cells = values.map((cell, i) => paginateSpeech(cell, fragment =>
      sceneTextHeight(fragment.trimEnd(), widths[i]! - 2, fontSize) <= line));
    return { values: cells.map(cell => cell.join("\n")), height: Math.max(1, ...cells.map(cell => cell.length)) * line };
  }
  const headings = fitRow(block.columns);
  const rows = block.rows.map(row => fitRow(row.map(display)));
  const room = box.height - headings.height - tableRowGap;
  if (room < line || rows.some(row => row.height > room)) return;
  const pages: SceneDisplayBlock[] = [];
  let values: string[][] = [], used = 0;
  for (const row of rows) {
    if (values.length && used + tableRowGap + row.height > room) {
      pages.push({ kind: "table", columns: headings.values, widths, rows: values, fontSize });
      values = []; used = 0;
    }
    used += (values.length ? tableRowGap : 0) + row.height;
    values.push(row.values);
  }
  pages.push({ kind: "table", columns: headings.values, widths, rows: values, fontSize });
  return pages;
}

/** Wrap with the same font metrics used for captions. Keep related zones together on a page. */
function zonePages(block: Zones, box: HouseConversationBox, baseFont: number, source: PuzzlerSource): DisplayZones[] {
  const preferredColumns = Math.min(block.zones.length, Math.max(1, Math.floor((box.width + 6) / 145)));
  const maxColumns = Math.min(block.zones.length, Math.max(1, Math.floor((box.width + 6) / 115)));
  const layout = (fontSize: number, columns: number) => {
    const cardWidth = (box.width - 6 * (columns - 1)) / columns;
    const lineHeightPx = Math.ceil(fontSize * 1.4);
    const maxLines = Math.max(1, Math.floor((box.height - 8) / lineHeightPx));
    const wrap = (text: string, role: ZoneLine["role"], playerId?: string): ZoneLine[] =>
      sceneTextPages(text, cardWidth - 15, lineHeightPx, fontSize).map(text => ({ text: text.trimEnd(), role, playerId }));
    const cards = block.zones.flatMap(zone => {
      const head = wrap(zone.label, "label");
      const metric = zone.value ?? (zone.meter ? zone.meter.value + " / " + zone.meter.target : "");
      const values = metric ? wrap(metric, "value") : [];
      if (zone.meter && values.length) values[values.length - 1]!.meter = zone.meter;
      const lines = [...head, ...values, ...zone.entries.flatMap(entry => {
        const title = [entry.playerId && sceneName(source, entry.playerId), entry.label].filter(Boolean).join(" · ");
        const full = [title, entry.value].filter(Boolean).join(" · ");
        const indent = entry.playerId ? lineHeightPx + 4 : 0;
        const available = Math.max(fontSize, cardWidth - 16 - indent);
        const amount = entry.value && title && Array.from(entry.value).reduce((n, c) => n + characterAdvance(c), 0) * fontSize < available * .35
          ? entry.value : undefined;
        const reserve = amount ? Math.ceil(Array.from(amount).reduce((n,c) => n + characterAdvance(c), 0) * fontSize) + 8 : 0;
        return sceneTextPages(amount ? title : full, available - reserve, lineHeightPx, fontSize).map((text, i) => ({
          text: text.trimEnd(), role: "entry" as const, playerId: entry.playerId, portrait: i === 0 && Boolean(entry.playerId),
          ...(i === 0 && amount && { amount }),
        }));
      })];
      const cards: DisplayZones["cards"] = [];
      for (let i = 0; i < lines.length;) {
        const repeat = i > 0 && head.length < maxLines ? head : [];
        const chunk = lines.slice(i, i + maxLines - repeat.length);
        cards.push({ emphasis: Boolean(zone.emphasis), lines: [...repeat, ...chunk] });
        i += chunk.length;
      }
      return cards;
    });
    const pages: DisplayZones[] = [];
    let used = 0;
    for (let i = 0; i < cards.length; i += columns) {
      const row = cards.slice(i, i + columns);
      const height = 8 + Math.max(...row.map(card => card.lines.length)) * lineHeightPx;
      if (!pages.length || used + 6 + height > box.height) {
        pages.push({ kind: "zones", columns, fontSize, cards: [] });
        used = 0;
      }
      pages.at(-1)!.cards.push(...row);
      used += height + (used ? 6 : 0);
    }
    return pages;
  };
  const initialFont = Math.max(14, Math.min(20, baseFont));
  let best = layout(initialFont, preferredColumns);
  for (let font = initialFont; best.length > 1 && font >= 14; font--) {
    for (let columns = preferredColumns; columns <= maxColumns; columns++) {
      const compact = layout(font, columns);
      if (compact.length < best.length) best = compact;
    }
  }
  return best;
}

function blockPages(block: SceneBlock, box: HouseConversationBox, fontSize: number, source: PuzzlerSource, scene: SceneRecipe): SceneDisplayBlock[] {
  if (block.kind === "grid") return [block];
  if (block.kind === "zones") return zonePages(block, box, fontSize, source);
  if (block.kind === "text") return sceneTextPages(block.text, box.width, box.height, fontSize).map(text => ({ kind: "text", text }));
  if (block.kind === "inventory") return inventoryPages(block, box.width, source, scene);
  if (block.kind === "table") {
    const table = tablePages(block, box, fontSize);
    if (table) return table;
    const pages: SceneDisplayBlock[] = [];
    const labelWidth = Math.floor(box.width * .40) - rowGap;
    const valueWidth = box.width - labelWidth - 2 * rowGap;
    const rowsPerPage = Math.max(1, Math.floor(box.height / (fontSize * lineHeight + rowGap)));
    const rows = block.rows.flatMap(row => row.flatMap((value, index) => {
        const labels = sceneTextPages(block.columns[index]!, labelWidth, fontSize * lineHeight, fontSize);
        const values = sceneTextPages(value === null ? "—" : String(value), valueWidth, fontSize * lineHeight, fontSize);
        return Array.from({ length: Math.max(labels.length, values.length) }, (_, lineIndex) => ({ label: labels[lineIndex] ?? "", value: values[lineIndex] ?? "" }));
    }));
    for (let index = 0; index < rows.length; index += rowsPerPage) pages.push({ kind: "rows", rows: rows.slice(index, index + rowsPerPage) });
    return pages;
  }
  const fallback: unknown = block;
  const title = typeof fallback === "object" && fallback !== null && "title" in fallback && typeof fallback.title === "string"
    ? fallback.title : "";
  return [{ kind: "text", text: title }];
}

function rankingPages(moment: SceneMoment, source: PuzzlerSource, width: number, height: number, fontSize: number): SceneDisplayBlock[] {
  const result = moment.result;
  if (!result) throw new Error("Result scene is missing its accepted receipt");
  fontSize = Math.min(20, fontSize);
  const selected = result.outcome.kind === "selection" ? new Set(result.outcome.playerIds) : null;
  const nameWidth = (id: string) => width - fontSize * (selected?.has(id) ? 5.6 : 1.7) - (selected?.has(id) ? 8 : 4);
  const entries = result.orderedPlayerIds.flatMap((playerId, index) => sceneTextPages(sceneName(source, playerId, moment.scene), nameWidth(playerId), fontSize * lineHeight, fontSize)
    .map(label => ({ playerId, label, rank: index + 1, selected: selected?.has(playerId) ?? false })));
  const size = Math.max(1, Math.floor(height / (fontSize * lineHeight + rowGap)));
  const pages: SceneDisplayBlock[] = [];
  for (let index = 0; index < entries.length; index += size) pages.push({ kind: "ranking", fontSize, rows: entries.slice(index, index + size) });
  return pages;
}

type PageContent = Partial<Pick<ScenePage, "text" | "primary" | "context" | "board" | "playInventories" | "participantInventories" | "caption">>;

function composePages(moment: SceneMoment, source: PuzzlerSource, g: ReturnType<typeof sceneGeometry>, participantInventories: ParticipantInventory[][]): PageContent[] {
  const scene = moment.scene;
  const slots = sceneSlots(moment);
  const copy = { left: 0, top: 0, width: g.primary.width - g.inset * 2 - 4, height: g.primary.height - g.inset * 2 - g.fontSize * lineHeight - 12 };
  if (scene.kind === "conversation" && moment.speech && g.conversation) {
    const layout = g.conversation;
    const speechPages = sceneTextPages(moment.speech.text, layout.copy.width, layout.copy.height, layout.fontSize);
    const caption = sceneConversationCaption(moment, source);
    const captions = sceneTextPages(caption, layout.caption.width, layout.caption.height, 16);
    const context = slots.context ? blockPages(slots.context, layout.context, 16, source, scene) : [];
    // Conversation beats paginate strictly on spoken speech pages — auxiliary context,
    // inventories, and captions never multiply beats or repeat a speech bubble.
    const count = speechPages.length;
    return speechPages.map((text, index) => ({
      text,
      caption: captions[Math.floor(index * captions.length / count)],
      context: context[Math.floor(index * context.length / count)],
      participantInventories: participantInventories[Math.floor(index * participantInventories.length / count)],
    }));
  }
  if (scene.kind === "play" && slots.board && g.board) {
    const { copy, detail, detailFont } = g.board;
    const text = scene.text ? sceneTextPages(scene.text, copy.width, copy.height, g.fontSize) : [];
    const block = slots.context ?? slots.main;
    const detailPages = block ? blockPages(block, detail, detailFont, source, scene) : [];
    const boardPages = slots.board.kind === "zones" ? zonePages(slots.board, g.board.grid, g.fontSize, source) : [slots.board];
    const count = Math.max(1, text.length, boardPages.length, detailPages.length);
    return Array.from({ length: count }, (_, i) => ({ board: boardPages[Math.floor(i * boardPages.length / count)],
      text: text[Math.floor(i * text.length / count)], context: detailPages[Math.floor(i * detailPages.length / count)] }));
  }
  const pages: PageContent[] = [];
  const addText = (text: string) => pages.push(...sceneTextPages(text, copy.width, copy.height, g.fontSize).map(fragment => ({ text: fragment })));
  const addBlock = (block: SceneBlock) => pages.push(...blockPages(block, copy, g.fontSize, source, scene).map(primary => ({ primary })));
  if (scene.kind === "rules") {
    if (scene.playerLabels?.length) addText(scene.playerLabels.map(({ playerId }) => sceneName(source, playerId, scene)).join("\n"));
    for (const rule of scene.rules) addText(rule);
  }
  if (scene.kind === "play") {
    if (scene.text && slots.main?.kind === "table" && copy.height >= 4 * g.fontSize * lineHeight) {
      const line = g.fontSize * lineHeight;
      const full = tablePages(slots.main, copy, g.fontSize);
      const table = full?.length === 1 && full[0]?.kind === "table" ? full[0] : undefined;
      const tableHeight = table && [table.columns, ...table.rows].reduce((total, row) => total +
        Math.max(...row.map(cell => cell.split("\n").length)) * Math.ceil(table.fontSize * lineHeight) + tableRowGap, -tableRowGap);
      const available = tableHeight ? copy.height - tableHeight - rowGap : copy.height * .36;
      const captionHeight = Math.min(sceneTextHeight(scene.text, copy.width, g.fontSize), Math.max(line, available));
      const captions = sceneTextPages(scene.text, copy.width, captionHeight, g.fontSize);
      const tableBox = { ...copy, height: copy.height - captionHeight - rowGap };
      const records = blockPages(slots.main, tableBox, g.fontSize, source, scene);
      const count = Math.max(captions.length, records.length);
      for (let i = 0; i < count; i++) {
        pages.push({ text: captions[Math.floor(i * captions.length / count)], primary: records[Math.floor(i * records.length / count)] });
      }
    } else {
      if (scene.text) addText(scene.text);
      if (slots.main) addBlock(slots.main);
    }
  }
  if (scene.kind === "results") {
    pages.push(...rankingPages(moment, source, copy.width, copy.height, g.fontSize).map(primary => ({ primary })));
    if (scene.details) addBlock(scene.details);
  }
  if (!pages.length) pages.push({});
  if (slots.context) {
    if (g.context) {
      const contextPages = blockPages(slots.context, g.context, 16, source, scene);
      const count = Math.max(pages.length, contextPages.length);
      const expanded = Array.from({ length: count }, (_, index) => ({ ...pages[Math.floor(index * pages.length / count)], context: contextPages[Math.floor(index * contextPages.length / count)] }));
      pages.splice(0, pages.length, ...expanded);
    } else {
      addBlock(slots.context);
    }
  }
  return pages;
}

function resolveMomentRecordingDurationMs(moment: TimedSceneMoment, options?: SceneTimelineOptions): number | undefined {
  const fromOptions = typeof options?.recordingDurationMs === "function"
    ? options.recordingDurationMs(moment)
    : options?.recordingDurationMs?.[moment.id];
  const durationMs = fromOptions ?? moment.recordingDurationMs ?? moment.recording?.durationMs ?? moment.speech?.recordingDurationMs ?? moment.speech?.recording?.durationMs;
  if (durationMs === undefined) return undefined;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error(`Recording duration must be a positive finite number: ${moment.id}`);
  }
  return durationMs;
}

function splitFramesAcrossPages(totalFrames: number, pageContents: readonly PageContent[]): number[] {
  const count = pageContents.length;
  if (count <= 1) return [Math.max(1, totalFrames)];
  const safeTotal = Math.max(count, totalFrames);
  const weights = pageContents.map(page => {
    const words = (page.text ?? "").trim().split(/\s+/u).filter(Boolean).length;
    return Math.max(1, words);
  });
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const result: number[] = [];
  let allocated = 0;
  let cumulativeWeight = 0;
  for (let index = 0; index < count; index++) {
    cumulativeWeight += weights[index]!;
    const remainingPages = count - index - 1;
    const targetEnd = index === count - 1
      ? safeTotal
      : Math.max(allocated + 1, Math.min(safeTotal - remainingPages, Math.round((safeTotal * cumulativeWeight) / totalWeight)));
    result.push(targetEnd - allocated);
    allocated = targetEnd;
  }
  return result;
}

export function prepareSceneTimeline(
  source: TimedPuzzlerSource,
  width: number,
  height: number,
  selectedIds?: readonly string[],
  options?: SceneTimelineOptions,
): SceneTimeline {
  const selected = selectedIds ? new Set(selectedIds) : null;
  if (selected && (selected.size !== selectedIds!.length || selectedIds!.some(id => !source.moments.some(moment => moment.id === id)))) {
    throw new Error("Selected cut references unknown or duplicate source moments");
  }
  const moments = source.moments.filter(moment => !selected || selected.has(moment.id));
  const resolvedSource: PuzzlerSource = { ...source, moments };
  const pages: ScenePage[] = [];
  let frame = 0;
  for (const moment of moments) {
    const participantInventories = prepareParticipantInventories(width, height, moment);
    const inventories = preparePlayInventories(moment, resolvedSource, width, height);
    const g = sceneGeometry(width, height, moment, resolvedSource, participantInventories.height, inventories[0]?.height);
    const scene = moment.scene;
    const heading = scene.kind === "play" && scene.actorId ? sceneName(resolvedSource, scene.actorId, scene) : scene.title;
    const headlines = g.headline && g.playHeader ? sceneTextPages(g.headline, g.playHeader.width, g.playHeader.height, g.fontSize) : [];
    const titlePages = sceneTextPages(heading, g.header.width, g.header.height, g.fontSize);
    const kicker = scene.kind === "rules" ? "Rules" : scene.kind === "results" ? moment.result?.outcome.kind === "ranking" ? "Ranking" : "Selection" : scene.kind === "play" ? scene.action : "";
    const kickerPages = kicker ? sceneTextPages(kicker, g.board ? g.board.action.width - 16 : g.primary.width - g.inset * 2 - 24, g.fontSize * lineHeight, g.fontSize) : [];
    const namePages = g.conversation && moment.speech ? moment.speech.participants.map((id, index) => {
      const box = g.conversation!.seats[index]!.name;
      const label = scene.playerLabels?.find(entry => entry.playerId === id)?.label;
      return { id, pages: sceneTextPages(boardOwnerName(resolvedSource, id, moment, false), box.width, box.height, 16),
        badges: label ? sceneTextPages(label, box.width - 4, 17, 12) : [] };
    }) : [];
    const content = composePages(moment, resolvedSource, g, participantInventories.pages);
    const isConversation = scene.kind === "conversation" && Boolean(moment.speech) && Boolean(g.conversation);
    // Conversations paginate strictly on speech pages; play beats never multiply for
    // auxiliary inventory shelf overflow or long actor names.
    const count = isConversation
      ? content.length
      : Math.max(content.length, scene.kind === "play" && scene.actorId ? 1 : titlePages.length, headlines.length, kickerPages.length);
    const resolvedPages = Array.from({ length: count }, (_, index) => content[Math.floor(index * content.length / count)]!);
    const momentRecordingMs = resolveMomentRecordingDurationMs(moment, options);
    const audioFrames = momentRecordingMs !== undefined
      ? splitFramesAcrossPages(msToFrames(momentRecordingMs), resolvedPages)
      : null;
    const momentStartMs = framesToMs(frame);
    for (let index = 0; index < count; index++) {
      const page = resolvedPages[index]!;
      const playInventories = inventories[Math.floor(index * inventories.length / count)];
      const names = Object.fromEntries(namePages.map(name => [name.id, name.pages[Math.floor(index * name.pages.length / count)]]));
      const playerBadges = Object.fromEntries(namePages.filter(name => name.badges.length).map(name => [name.id, name.badges[Math.floor(index * name.badges.length / count)]]));
      const kicker = kickerPages[Math.floor(index * kickerPages.length / count)];
      const title = titlePages[Math.floor(index * titlePages.length / count)]!;
      const headline = headlines[Math.floor(index * headlines.length / count)];
      const startMs = framesToMs(frame);
      let pageRecordingMs: number | undefined;
      if (audioFrames) {
        const pageFrameCount = audioFrames[index]!;
        frame += pageFrameCount;
        pageRecordingMs = framesToMs(pageFrameCount);
      } else if (isConversation) {
        const spokenMs = visualSpeechReadingMs(page.text ?? "");
        frame += msToFrames(spokenMs > 0 ? spokenMs : 3000);
      } else {
        // A persistent board key and hands stay available throughout a play.
        // Only read an auxiliary block on the clock when it is the content or needs paging.
        const sameContext = content[0]?.context === content.at(-1)?.context;
        const readContext = !page.text || !sameContext || !page.board;
        const persistentTable = Boolean(page.text && page.primary?.kind === "table" && content[0]?.primary === content.at(-1)?.primary);
        const block = page.primary ?? (readContext ? page.context : undefined);
        const detail = block?.kind === "text" ? block.text : block?.kind === "rows" ? block.rows.map(row => `${row.label} ${row.value}`).join(" ")
          : block?.kind === "table" && !persistentTable ? [...block.columns, ...block.rows.flat()].join(" ")
          : block?.kind === "zones" ? block.cards.flatMap(card => card.lines.map(line => [line.text, line.amount].filter(Boolean).join(" "))).join(" ")
          : block?.kind === "ranking" ? block.rows.map(row => row.label).join(" ") : null;
        const boardText = page.board?.kind === "zones" ? page.board.cards.flatMap(card => card.lines.map(line => [line.text, line.amount].filter(Boolean).join(" "))).join(" ") : undefined;
        // Never bill participant names (neither conversation names nor the play actor's name header).
        const readableTitle = scene.kind === "play" && scene.actorId ? undefined : title;
        const read = [headline, readableTitle, kicker, page.text, page.caption, detail, boardText].filter(Boolean).join(" ");
        frame += msToFrames(Math.max(3500, visualSpeechReadingMs(read)));
      }
      pages.push({ ...page, playInventories, momentId: moment.id, startMs, endMs: framesToMs(frame), momentStartMs, ...(pageRecordingMs !== undefined && { recordingDurationMs: pageRecordingMs }), names, ...(Object.keys(playerBadges).length && { playerBadges }), kicker, participantInventoryHeight: participantInventories.height,
        title, ...(headline && {playTitle: headline}), text: page.text ?? "", focusId: moment.speech?.speakerId ?? (scene.kind === "play" ? scene.actorId ?? null : null) });
    }
  }
  return { width, height, pages, source: resolvedSource, durationMs: framesToMs(frame) };
}

export function sampleScene(timeline: SceneTimeline, elapsedMs: number): { page: ScenePage | null; index: number } {
  const frame = (ms: number) => Math.floor(ms * .03 + 1e-7);
  const time = Math.max(0, Math.min(frame(elapsedMs), Math.max(0, frame(timeline.durationMs) - 1)));
  const index = timeline.pages.findIndex(page => time >= frame(page.startMs) && time < frame(page.endMs));
  return { page: timeline.pages[index] ?? null, index };
}
