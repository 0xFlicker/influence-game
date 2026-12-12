import { competitionResultSchema, type CompetitionResult } from "./result";
import { idSchema, objectSchema, validateValue } from "./schemas";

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

export type SceneBlock =
  | { kind: "text"; text: string }
  | { kind: "grid"; width: number; height: number; coordinates?: boolean; cells: SceneGridMark[] }
  | { kind: "zones"; zones: SceneZone[] }
  | { kind: "inventory"; owners: { playerId: string; items: { label: string; count?: number; appearance?: { kind: "shape"; cells: SceneCell[] } | { kind: "card"; suit: string } }[] }[] }
  | { kind: "table"; columns: string[]; rows: (string | number | null)[][] };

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

/** Only the House attaches identity, accepted speech, and the result receipt. */
export interface SceneMoment {
  id: string;
  ordinal: number;
  scene: SceneRecipe;
  speech?: SceneSpeech;
  result?: SceneResult;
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
  result: objectSchema({ orderedPlayerIds: ids, outcome: competitionResultSchema }),
}, ["speech", "result"]);

function assertSceneBlock(block: SceneBlock | undefined, roster: readonly string[]) {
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
  if (moment.result) {
    const { orderedPlayerIds, outcome } = moment.result;
    if (orderedPlayerIds.length !== roster.length || orderedPlayerIds.some(id => !roster.includes(id))) throw new Error("Scene result ranking differs from the frozen roster");
    if (outcome.kind === "ranking" && (outcome.orderedPlayerIds.length !== orderedPlayerIds.length ||
        outcome.orderedPlayerIds.some((id, index) => id !== orderedPlayerIds[index]))) throw new Error("Scene outcome differs from the accepted ranking");
    if (outcome.kind === "selection" && outcome.playerIds.some(id => !roster.includes(id))) throw new Error("Scene selection differs from the frozen roster");
  }
  return moment;
}
