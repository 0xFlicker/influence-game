import { competitionResultSchema, type CompetitionResult } from "./result";
import { idSchema, objectSchema, validateValue } from "./schemas";
import {
  SCENE_SVG_MAX_COORD,
  SCENE_SVG_MAX_DEPTH,
  SCENE_SVG_MAX_ELEMENTS,
  SCENE_SVG_MAX_PATH_LENGTH,
  SCENE_SVG_MAX_POINTS,
  SCENE_SVG_MAX_TEXT_LENGTH,
  SCENE_SVG_MAX_VIEWBOX,
  SCENE_SVG_MIN_COORD,
} from "./scene-svg-limits";

export interface SceneCell { column: number; row: number }
export interface SceneGridMark extends SceneCell {
  ownerId?: string;
  label?: string;
  highlight?: boolean;
  terrain?: "barrier" | "goal";
  tokens?: { playerId: string; label?: string }[];
}
export interface SceneZone {
  label: string;
  value?: string;
  emphasis?: boolean;
  meter?: { value: number; target: number };
  entries: { label: string; playerId?: string; value?: string }[];
}

export interface SceneSvgPoint {
  x: number;
  y: number;
}

export interface SceneSvgPresentation {
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  strokeDasharray?: string;
  strokeLinecap?: "butt" | "round" | "square";
  strokeLinejoin?: "miter" | "round" | "bevel";
  opacity?: number;
  fillOpacity?: number;
  strokeOpacity?: number;
  transform?: string;
  seatColorOf?: string;
}

export type SceneSvgElement = SceneSvgPresentation & (
  | { kind: "rect"; x: number; y: number; width: number; height: number; rx?: number; ry?: number }
  | { kind: "circle"; cx: number; cy: number; r: number }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number }
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "polyline"; points: SceneSvgPoint[] }
  | { kind: "polygon"; points: SceneSvgPoint[] }
  | { kind: "path"; d: string }
  | {
      kind: "text";
      x: number;
      y: number;
      text?: string;
      seatSymbolOf?: string;
      seatNameOf?: string;
      fontSize?: number;
      fontWeight?: "normal" | "medium" | "semibold" | "bold";
      textAnchor?: "start" | "middle" | "end";
      dominantBaseline?: "auto" | "middle" | "central" | "hanging";
    }
  | { kind: "g"; children: SceneSvgElement[] }
);

export interface SceneSvgBlock {
  kind: "svg";
  viewBox: { width: number; height: number };
  title: string;
  elements: SceneSvgElement[];
}

export {
  SCENE_SVG_MAX_VIEWBOX,
  SCENE_SVG_MIN_COORD,
  SCENE_SVG_MAX_COORD,
  SCENE_SVG_MAX_ELEMENTS,
  SCENE_SVG_MAX_DEPTH,
  SCENE_SVG_MAX_POINTS,
  SCENE_SVG_MAX_PATH_LENGTH,
  SCENE_SVG_MAX_TEXT_LENGTH,
} from "./scene-svg-limits";

export type SceneBlock =
  | { kind: "text"; text: string }
  | { kind: "grid"; width: number; height: number; coordinates?: boolean; cells: SceneGridMark[] }
  | { kind: "zones"; zones: SceneZone[] }
  | { kind: "inventory"; owners: { playerId: string; items: { label: string; count?: number; appearance?: { kind: "shape"; cells: SceneCell[] } | { kind: "card"; suit: string } }[] }[] }
  | { kind: "table"; columns: string[]; rows: (string | number | null)[][] }
  | SceneSvgBlock;

type SceneContext = { context?: SceneBlock };
type SceneInventory = { inventory?: Extract<SceneBlock, { kind: "inventory" }> };

/** Game-assigned labels visible to this audience at this moment. Names come from the frozen cast. */
export type ScenePlayerLabel = { playerId: string; label: string };
export type SceneRecipe = { title: string; backgroundAssetId?: string; playerLabels?: ScenePlayerLabel[] } & (
  | ({ kind: "rules"; rules: string[] } & SceneContext)
  | ({ kind: "play"; action: string; text?: string; actorId?: string; main?: SceneBlock } & SceneContext & SceneInventory)
  | ({ kind: "conversation" } & SceneContext & SceneInventory)
  | { kind: "results"; details?: SceneBlock }
);

export interface SceneSpeech {
  speakerId: string;
  previousSpeakerId: string | null;
  channelKind: "lobby" | "group" | "whisper";
  participants: string[];
  text: string;
  addressedPlayerId: string | null;
  replyToPlayerId: string | null;
}

export interface SceneResult {
  orderedPlayerIds: string[];
  outcome: CompetitionResult;
}

export interface SceneThinking {
  actorId: string;
  text: string;
}

/** Only the House attaches identity, accepted speech, thinking, and the result receipt. */
export interface SceneMoment {
  id: string;
  ordinal: number;
  scene: SceneRecipe;
  speech?: SceneSpeech;
  movement?: { players: string[]; members: string[] };
  thinking?: SceneThinking;
  result?: SceneResult;
}

/** House-owned, independently selectable room change. Only open groups appear.
 * No vote, invitation, or private thread is needed to render this moment. */
export function mingleMovementScene(
  groups: readonly { id: string; members: string[] }[],
  movement: { groupId: string; players: string[] },
  seats: readonly { id: string; name: string }[],
  backgroundAssetId: string,
): Pick<SceneMoment, "scene" | "movement"> {
  const destination = groups.find(group => group.id === movement.groupId);
  if (!destination || !movement.players.every(id => destination.members.includes(id))) {
    throw new Error("Movement does not match the accepted Mingle directory");
  }
  const names = movement.players.map(id => seats.find(seat => seat.id === id)!.name);
  const group = `Group ${destination.id.slice(1)}`;
  const forming = destination.members.length === names.length;
  const text = names.length === 2 ? `${names.join(" and ")} form ${group}.`
    : forming ? `${names[0]} leaves to start ${group}.` : `${names[0]} joins ${group}.`;
  return {
    scene: { kind: "play", title: "Mingle", action: forming ? "New group" : "Group change", text, backgroundAssetId },
    movement: { players: movement.players, members: destination.members },
  };
}

const text = { type: "string" };
const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
const list = (items: object, minItems = 0) => ({ type: "array", items, minItems });
const ids = { ...list(idSchema, 1), uniqueItems: true };
const coordinate = { type: "integer", minimum: 0, maximum: 31 };
const gridSize = { type: "integer", minimum: 1, maximum: 32 };
const cell = { column: coordinate, row: coordinate };

const sceneInventorySchema = objectSchema({
  kind: { const: "inventory" },
  owners: list(objectSchema({ playerId: idSchema, items: list(objectSchema({
    label: idSchema,
    count: { type: "integer", minimum: 0 },
    appearance: { oneOf: [
      objectSchema({ kind: { const: "shape" }, cells: { ...list(objectSchema(cell), 1), uniqueItems: true } }),
      objectSchema({ kind: { const: "card" }, suit: idSchema }),
    ] },
  }, ["count", "appearance"])) })),
});

const svgCoord = { type: "number", minimum: SCENE_SVG_MIN_COORD, maximum: SCENE_SVG_MAX_COORD };
const svgPositiveSize = { type: "number", exclusiveMinimum: 0, maximum: SCENE_SVG_MAX_VIEWBOX };
const svgRadius = { type: "number", minimum: 0, maximum: SCENE_SVG_MAX_VIEWBOX };
const svgUnit = { type: "number", minimum: 0, maximum: 1 };
const svgPoint = objectSchema({ x: svgCoord, y: svgCoord });
const svgPresentationProps = {
  fill: { type: "string", minLength: 1, maxLength: 64 },
  stroke: { type: "string", minLength: 1, maxLength: 64 },
  strokeWidth: { type: "number", minimum: 0, maximum: 128 },
  strokeDasharray: { type: "string", minLength: 1, maxLength: 64 },
  strokeLinecap: { enum: ["butt", "round", "square"] },
  strokeLinejoin: { enum: ["miter", "round", "bevel"] },
  opacity: svgUnit,
  fillOpacity: svgUnit,
  strokeOpacity: svgUnit,
  transform: { type: "string", minLength: 1, maxLength: 160 },
  seatColorOf: idSchema,
};
const svgOptionalPresentation = Object.keys(svgPresentationProps);

function buildSvgElementSchema(remainingDepth: number): object {
  const leafVariants: object[] = [
    objectSchema(
      { ...svgPresentationProps, kind: { const: "rect" }, x: svgCoord, y: svgCoord, width: svgPositiveSize, height: svgPositiveSize, rx: svgRadius, ry: svgRadius },
      [...svgOptionalPresentation, "rx", "ry"],
    ),
    objectSchema(
      { ...svgPresentationProps, kind: { const: "circle" }, cx: svgCoord, cy: svgCoord, r: svgPositiveSize },
      svgOptionalPresentation,
    ),
    objectSchema(
      { ...svgPresentationProps, kind: { const: "ellipse" }, cx: svgCoord, cy: svgCoord, rx: svgPositiveSize, ry: svgPositiveSize },
      svgOptionalPresentation,
    ),
    objectSchema(
      { ...svgPresentationProps, kind: { const: "line" }, x1: svgCoord, y1: svgCoord, x2: svgCoord, y2: svgCoord },
      svgOptionalPresentation,
    ),
    objectSchema(
      { ...svgPresentationProps, kind: { const: "polyline" }, points: { ...list(svgPoint, 2), maxItems: SCENE_SVG_MAX_POINTS } },
      svgOptionalPresentation,
    ),
    objectSchema(
      { ...svgPresentationProps, kind: { const: "polygon" }, points: { ...list(svgPoint, 3), maxItems: SCENE_SVG_MAX_POINTS } },
      svgOptionalPresentation,
    ),
    objectSchema(
      { ...svgPresentationProps, kind: { const: "path" }, d: { type: "string", minLength: 1, maxLength: SCENE_SVG_MAX_PATH_LENGTH } },
      svgOptionalPresentation,
    ),
    objectSchema(
      {
        ...svgPresentationProps,
        kind: { const: "text" },
        x: svgCoord,
        y: svgCoord,
        text: { type: "string", maxLength: SCENE_SVG_MAX_TEXT_LENGTH },
        seatSymbolOf: idSchema,
        seatNameOf: idSchema,
        fontSize: { type: "number", minimum: 4, maximum: 256 },
        fontWeight: { enum: ["normal", "medium", "semibold", "bold"] },
        textAnchor: { enum: ["start", "middle", "end"] },
        dominantBaseline: { enum: ["auto", "middle", "central", "hanging"] },
      },
      [...svgOptionalPresentation, "text", "seatSymbolOf", "seatNameOf", "fontSize", "fontWeight", "textAnchor", "dominantBaseline"],
    ),
  ];
  if (remainingDepth > 0) {
    leafVariants.push(
      objectSchema(
        {
          ...svgPresentationProps,
          kind: { const: "g" },
          children: { ...list(buildSvgElementSchema(remainingDepth - 1), 1), maxItems: SCENE_SVG_MAX_ELEMENTS },
        },
        svgOptionalPresentation,
      ),
    );
  }
  return { oneOf: leafVariants };
}

export const sceneSvgBlockSchema = objectSchema({
  kind: { const: "svg" },
  viewBox: objectSchema({ width: svgPositiveSize, height: svgPositiveSize }),
  title: { type: "string", minLength: 1, maxLength: SCENE_SVG_MAX_TEXT_LENGTH },
  elements: { ...list(buildSvgElementSchema(SCENE_SVG_MAX_DEPTH), 1), maxItems: SCENE_SVG_MAX_ELEMENTS },
});

export const sceneBlockSchema = { oneOf: [
  objectSchema({ kind: { const: "text" }, text }),
  objectSchema({ kind: { const: "grid" }, width: gridSize, height: gridSize, coordinates: { type: "boolean" },
    cells: list(objectSchema({ ...cell, ownerId: idSchema, label: text, highlight: { type: "boolean" },
      terrain: { enum: ["barrier", "goal"] }, tokens: list(objectSchema({ playerId: idSchema, label: idSchema }, ["label"]), 1) },
    ["ownerId", "label", "highlight", "terrain", "tokens"])) }, ["coordinates"]),
  objectSchema({ kind: { const: "zones" }, zones: list(objectSchema({
    label: idSchema, value: text, emphasis: { type: "boolean" },
    meter: objectSchema({ value: { type: "number", minimum: 0 }, target: { type: "number", exclusiveMinimum: 0 } }),
    entries: list(objectSchema({ label: text, playerId: idSchema, value: text }, ["playerId", "value"])),
  }, ["value", "emphasis", "meter"]), 1) }),
  sceneInventorySchema,
  objectSchema({ kind: { const: "table" }, columns: list(idSchema, 1), rows: list(list({ type: ["string", "number", "null"] })) }),
  sceneSvgBlockSchema,
] };

const sceneHeader = { title: idSchema, backgroundAssetId: idSchema, playerLabels: list(objectSchema({ playerId: idSchema, label: idSchema })) };
const optionalHeader = ["backgroundAssetId", "playerLabels"];
export const sceneRecipeSchema = { oneOf: [
  objectSchema({ ...sceneHeader, kind: { const: "rules" }, rules: list(idSchema, 1), context: sceneBlockSchema }, [...optionalHeader, "context"]),
  objectSchema({ ...sceneHeader, kind: { const: "play" }, action: idSchema, text, actorId: idSchema, main: sceneBlockSchema,
    context: sceneBlockSchema, inventory: sceneInventorySchema }, [...optionalHeader, "text", "actorId", "main", "context", "inventory"]),
  objectSchema({ ...sceneHeader, kind: { const: "conversation" }, context: sceneBlockSchema, inventory: sceneInventorySchema }, [...optionalHeader, "context", "inventory"]),
  objectSchema({ ...sceneHeader, kind: { const: "results" }, details: sceneBlockSchema }, [...optionalHeader, "details"]),
] };

export const sceneRecipesSchema = list(sceneRecipeSchema);
export const sceneMomentSchema = objectSchema({
  id: idSchema,
  ordinal: { type: "integer", minimum: 1 },
  scene: sceneRecipeSchema,
  speech: objectSchema({ speakerId: idSchema, previousSpeakerId: nullable(idSchema), channelKind: { enum: ["lobby", "group", "whisper"] },
    participants: ids, text: idSchema, addressedPlayerId: nullable(idSchema), replyToPlayerId: nullable(idSchema) }),
  movement: objectSchema({ players: { ...ids, maxItems: 2 }, members: ids }),
  thinking: objectSchema({ actorId: idSchema, text: idSchema }),
  result: objectSchema({ orderedPlayerIds: ids, outcome: competitionResultSchema }),
}, ["speech", "thinking", "result", "movement"]);

const SVG_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SVG_RGB_COLOR = /^rgba?\(\s*\d{1,3}%?\s*(?:,\s*\d{1,3}%?\s*,\s*\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?|\s+\d{1,3}%?\s+\d{1,3}%?(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?)\s*\)$/;
const SVG_HSL_COLOR = /^hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg)?\s*(?:,\s*\d{1,3}(?:\.\d+)?%\s*,\s*\d{1,3}(?:\.\d+)?%(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?|\s+\d{1,3}(?:\.\d+)?%\s+\d{1,3}(?:\.\d+)?%(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?)\s*\)$/;
const SVG_SAFE_KEYWORDS = new Set(["none", "transparent", "currentColor"]);
const SVG_DASHARRAY = /^\d+(?:\.\d+)?(?:[\s,]+\d+(?:\.\d+)?)*$/;
const SVG_PATH_DATA = /^\s*[Mm][MmZzLlHhVvCcSsQqTtAa0-9.,+\-\s]*$/;
const SVG_TRANSFORM_OP = /(translate|scale|rotate|skewX|skewY|matrix)\(\s*([^()]*)\s*\)/g;
const SVG_UNSAFE_TEXT = /[<>]|javascript:|vbscript:|data:text\/html|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/i;

function isSafeSvgColor(value: string): boolean {
  const trimmed = value.trim();
  return SVG_SAFE_KEYWORDS.has(trimmed) || SVG_HEX_COLOR.test(trimmed) || SVG_RGB_COLOR.test(trimmed) || SVG_HSL_COLOR.test(trimmed);
}

function isSafeSvgTransform(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return false;
  let cursor = 0;
  let count = 0;
  SVG_TRANSFORM_OP.lastIndex = 0;
  for (let match = SVG_TRANSFORM_OP.exec(trimmed); match !== null; match = SVG_TRANSFORM_OP.exec(trimmed)) {
    const gap = trimmed.slice(cursor, match.index);
    if (gap && !/^[\s,]+$/.test(gap)) return false;
    cursor = match.index + match[0].length;
    count++;
    const fn = match[1]!;
    const rawArgs = match[2]!.trim().split(/[\s,]+/).filter(Boolean);
    const nums = rawArgs.map(Number);
    if (nums.some(n => !Number.isFinite(n) || n < -SCENE_SVG_MAX_COORD || n > SCENE_SVG_MAX_COORD)) return false;
    const validArity = fn === "translate" || fn === "scale" ? nums.length === 1 || nums.length === 2
      : fn === "rotate" ? nums.length === 1 || nums.length === 3
        : fn === "skewX" || fn === "skewY" ? nums.length === 1
          : nums.length === 6;
    if (!validArity) return false;
  }
  return count > 0 && cursor === trimmed.length;
}

function assertSvgFinite(value: number, label: string) {
  if (!Number.isFinite(value)) throw new Error(`Scene svg ${label} must be finite`);
}

function assertSceneSvgBlock(block: SceneSvgBlock, roster: readonly string[]) {
  assertSvgFinite(block.viewBox.width, "viewBox.width");
  assertSvgFinite(block.viewBox.height, "viewBox.height");
  if (!block.title.trim() || SVG_UNSAFE_TEXT.test(block.title)) {
    throw new Error("Scene svg title must be safe non-empty text");
  }
  let elementCount = 0;
  const walk = (elements: readonly SceneSvgElement[], depth: number) => {
    if (depth > SCENE_SVG_MAX_DEPTH) throw new Error("Scene svg nesting exceeds maximum depth");
    for (const el of elements) {
      if (++elementCount > SCENE_SVG_MAX_ELEMENTS) throw new Error("Scene svg exceeds maximum element count");
      if (el.fill !== undefined && !isSafeSvgColor(el.fill)) throw new Error("Scene svg fill must be a safe color");
      if (el.stroke !== undefined && !isSafeSvgColor(el.stroke)) throw new Error("Scene svg stroke must be a safe color");
      if (el.strokeWidth !== undefined) assertSvgFinite(el.strokeWidth, "strokeWidth");
      if (el.strokeDasharray !== undefined && !SVG_DASHARRAY.test(el.strokeDasharray.trim())) throw new Error("Scene svg strokeDasharray is invalid");
      if (el.opacity !== undefined) assertSvgFinite(el.opacity, "opacity");
      if (el.fillOpacity !== undefined) assertSvgFinite(el.fillOpacity, "fillOpacity");
      if (el.strokeOpacity !== undefined) assertSvgFinite(el.strokeOpacity, "strokeOpacity");
      if (el.transform !== undefined && !isSafeSvgTransform(el.transform)) throw new Error("Scene svg transform is invalid");
      if (el.seatColorOf !== undefined && !roster.includes(el.seatColorOf)) throw new Error("Scene svg seatColorOf is outside the frozen roster");
      switch (el.kind) {
        case "rect":
          assertSvgFinite(el.x, "rect.x"); assertSvgFinite(el.y, "rect.y");
          assertSvgFinite(el.width, "rect.width"); assertSvgFinite(el.height, "rect.height");
          if (el.rx !== undefined) assertSvgFinite(el.rx, "rect.rx");
          if (el.ry !== undefined) assertSvgFinite(el.ry, "rect.ry");
          break;
        case "circle":
          assertSvgFinite(el.cx, "circle.cx"); assertSvgFinite(el.cy, "circle.cy"); assertSvgFinite(el.r, "circle.r");
          break;
        case "ellipse":
          assertSvgFinite(el.cx, "ellipse.cx"); assertSvgFinite(el.cy, "ellipse.cy");
          assertSvgFinite(el.rx, "ellipse.rx"); assertSvgFinite(el.ry, "ellipse.ry");
          break;
        case "line":
          assertSvgFinite(el.x1, "line.x1"); assertSvgFinite(el.y1, "line.y1");
          assertSvgFinite(el.x2, "line.x2"); assertSvgFinite(el.y2, "line.y2");
          break;
        case "polyline":
        case "polygon":
          for (const pt of el.points) { assertSvgFinite(pt.x, `${el.kind}.x`); assertSvgFinite(pt.y, `${el.kind}.y`); }
          break;
        case "path":
          if (!SVG_PATH_DATA.test(el.d)) throw new Error("Scene svg path data contains unsupported commands");
          break;
        case "text":
          assertSvgFinite(el.x, "text.x"); assertSvgFinite(el.y, "text.y");
          if (el.fontSize !== undefined) assertSvgFinite(el.fontSize, "text.fontSize");
          if (el.seatSymbolOf !== undefined && !roster.includes(el.seatSymbolOf)) throw new Error("Scene svg seatSymbolOf is outside the frozen roster");
          if (el.seatNameOf !== undefined && !roster.includes(el.seatNameOf)) throw new Error("Scene svg seatNameOf is outside the frozen roster");
          if (el.text !== undefined && SVG_UNSAFE_TEXT.test(el.text)) throw new Error("Scene svg text contains unsafe content");
          if (!el.text?.trim() && !el.seatSymbolOf && !el.seatNameOf) throw new Error("Scene svg text requires visible content or a seat binding");
          break;
        case "g":
          walk(el.children, depth + 1);
          break;
      }
    }
  };
  walk(block.elements, 0);
}

function assertSceneBlock(block: SceneBlock | undefined, roster: readonly string[]) {
  if (block?.kind === "svg") assertSceneSvgBlock(block, roster);
  if (block?.kind === "grid") {
    const coordinates = new Set<string>();
    for (const cell of block.cells) {
      const key = `${cell.column},${cell.row}`;
      if (coordinates.has(key) || cell.column >= block.width || cell.row >= block.height) throw new Error("Scene grid marks require unique cells within the board");
      if (cell.ownerId !== undefined && !roster.includes(cell.ownerId)) throw new Error("Scene grid owner is outside the frozen roster");
      const tokens = cell.tokens?.map(token => token.playerId) ?? [];
      if (tokens.some(id => !roster.includes(id)) || new Set(tokens).size !== tokens.length) throw new Error("Grid tokens require distinct roster members within a cell");
      coordinates.add(key);
    }
  }
  if (block?.kind === "zones") {
    for (const zone of block.zones) for (const entry of zone.entries) {
      if (entry.playerId !== undefined && !roster.includes(entry.playerId)) throw new Error("Scene zone player is outside the frozen roster");
      if (!entry.label.trim() && !entry.playerId && !entry.value?.trim()) throw new Error("Scene zone entry requires visible content");
    }
  }
  if (block?.kind === "inventory") {
    const owners = block.owners.map(owner => owner.playerId);
    if (new Set(owners).size !== owners.length || owners.some(owner => !roster.includes(owner))) throw new Error("Scene inventory requires distinct owners from the frozen roster");
  }
  if (block?.kind === "table" && block.rows.some(row => row.length !== block.columns.length)) throw new Error("Scene table rows must match their headers");
}

export function validateSceneRecipe(value: unknown, roster: readonly string[], assetIds: readonly string[]): SceneRecipe {
  const scene = validateValue<SceneRecipe>(sceneRecipeSchema, value, "scene recipe");
  if (scene.backgroundAssetId !== undefined && !assetIds.includes(scene.backgroundAssetId)) throw new Error("Scene background is not declared by the frozen package");
  if (scene.kind === "play" && scene.actorId !== undefined && !roster.includes(scene.actorId)) throw new Error("Scene actor is outside the frozen roster");
  if (scene.playerLabels) {
    const players = scene.playerLabels.map(({ playerId }) => playerId);
    if (players.some(id => !roster.includes(id)) || new Set(players).size !== players.length) throw new Error("Scene player labels require distinct players from the frozen roster");
  }
  if (scene.kind !== "results") assertSceneBlock(scene.context, roster);
  if (scene.kind === "play") assertSceneBlock(scene.main, roster);
  if (scene.kind === "play" || scene.kind === "conversation") assertSceneBlock(scene.inventory, roster);
  if (scene.kind === "results") assertSceneBlock(scene.details, roster);
  return scene;
}

export function validateSceneMoment(value: unknown, roster: readonly string[], assetIds: readonly string[]): SceneMoment {
  const moment = validateValue<SceneMoment>(sceneMomentSchema, value, "scene moment");
  validateSceneRecipe(moment.scene, roster, assetIds);
  if ((moment.scene.kind === "conversation") !== Boolean(moment.speech) || (moment.scene.kind === "results") !== Boolean(moment.result)) {
    throw new Error("Scene speech and results require the matching accepted source");
  }
  if (moment.movement) {
    const { players, members } = moment.movement;
    if (moment.scene.kind !== "play" || !moment.scene.text || moment.scene.actorId || moment.thinking
      || players.some(id => !members.includes(id)) || members.some(id => !roster.includes(id))) {
      throw new Error("Mingle movement requires a visible destination and its accepted players");
    }
  }
  if (moment.speech) {
    const { speakerId, previousSpeakerId, addressedPlayerId, replyToPlayerId, participants } = moment.speech;
    if (participants.some(id => !roster.includes(id)) || [speakerId, previousSpeakerId, addressedPlayerId, replyToPlayerId].some(id => id !== null && !participants.includes(id))) {
      throw new Error("Scene speech identities must match the accepted participants");
    }
    if (moment.scene.kind === "conversation" && moment.scene.inventory?.owners.some(owner => !participants.includes(owner.playerId))) {
      throw new Error("Conversation participant inventory requires an accepted participant");
    }
    if (moment.scene.playerLabels?.some(({ playerId }) => !participants.includes(playerId))) throw new Error("Conversation player labels require an accepted participant");
  }
  if (moment.thinking) {
    if (!roster.includes(moment.thinking.actorId)) {
      throw new Error("Scene thinking actor is outside the frozen roster");
    }
    if (!moment.thinking.text.trim()) {
      throw new Error("Scene thinking text must be non-empty");
    }
    if (moment.scene.kind === "conversation") {
      if (!moment.speech || moment.thinking.actorId !== moment.speech.speakerId) {
        throw new Error("Conversation thinking actor must match the accepted speaker");
      }
    } else if (moment.scene.kind === "play") {
      if (!moment.scene.actorId || moment.thinking.actorId !== moment.scene.actorId) {
        throw new Error("Play thinking requires a matching scene actor");
      }
    } else {
      throw new Error("Scene thinking is only valid on conversation and actor-owned play moments");
    }
  }
  if (moment.result) {
    const { orderedPlayerIds, outcome } = moment.result;
    if (orderedPlayerIds.length !== roster.length || orderedPlayerIds.some(id => !roster.includes(id))) throw new Error("Scene result ranking differs from the frozen roster");
    if (outcome.kind === "ranking" && (outcome.orderedPlayerIds.length !== orderedPlayerIds.length ||
        outcome.orderedPlayerIds.some((id, index) => id !== orderedPlayerIds[index]))) throw new Error("Scene outcome differs from the accepted ranking");
    if (outcome.kind === "selection" && outcome.playerIds.some(id => !roster.includes(id))) throw new Error("Scene selection differs from the frozen roster");
  }
  return moment;
}
