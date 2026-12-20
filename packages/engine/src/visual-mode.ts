import { Phase } from "./types";

export type VisualRoomId = "lobby" | "mingle-1" | "mingle-2" | "mingle-3" | "mingle-4" | "mingle-5" | "tribunal" | "finals" | "diary";
export interface VisualRoomDefinition {
  id: VisualRoomId;
  version: number;
  name: string;
  direction: string;
  sections: readonly { id: string; furniture: string; positions: readonly string[] }[];
}
const room = (
  id: VisualRoomId,
  name: string,
  direction: string,
  sections: VisualRoomDefinition["sections"],
  version = 1,
): VisualRoomDefinition => ({ id, version, name, direction, sections });
const seating = (id: string, furniture: string) => ({ id, furniture, positions: ["left seat", "center seat", "right seat", "foreground chair", "standing left", "standing right"] });

/** Stable art direction and reusable staging inventory; never a gameplay capacity limit. */
export const VISUAL_ROOMS: Readonly<Record<VisualRoomId, VisualRoomDefinition>> = {
  lobby: room("lobby", "Lobby", "Warm ivory plaster, oak floor, rust couch, cream chairs, pale kitchen bar and dark garden windows.", [
    seating("couch", "rust couch and two cream chairs"),
    { id: "bar", furniture: "pale kitchen counter and three oak stools", positions: ["left stool", "middle stool", "right stool", "behind counter left", "behind counter right", "standing beside counter"] },
    seating("window", "green window bench and cream chairs"),
  ]),
  "mingle-1": room("mingle-1", "Garden nook", "Muted green upholstery, pale stone and garden windows. Quiet, tucked-away corner in soft daylight and warm lamp light.", [seating("garden", "green bench and pale armchairs")]),
  "mingle-2": room("mingle-2", "Kitchen corner", "Terracotta accents, oak cabinetry, pale counter and warm pendant lights. A lived-in but uncluttered kitchen.", [
    { id: "kitchen", furniture: "pale counter and stools", positions: ["left stool", "middle stool", "right stool", "behind counter left", "behind counter right", "standing beside counter"] },
  ]),
  "mingle-3": room("mingle-3", "Reading lounge", "Muted blue upholstery, dark wood and sparse shelving. Warm reading lamps, no busy wall of books.", [seating("reading", "blue couch and dark wood armchairs")]),
  "mingle-4": room("mingle-4", "Music room", "Ochre upholstery, warm wood and one upright piano as a background landmark. Soft architectural lighting.", [seating("music", "ochre settee and wood-framed chairs")]),
  "mingle-5": room("mingle-5", "Den", "Muted plum upholstery, warm grey plaster and walnut furniture. A low coffee table, simple wall sconces and soft warm lighting; quiet and uncluttered.", [seating("den", "plum sofa, walnut-framed armchairs and a low coffee table")]),
  tribunal: room(
    "tribunal",
    "Tribunal",
    "Neutral matte charcoal plaster walls, subtle dark wood trim, quiet warm-neutral floor, and restrained overhead lighting. A tense, uncluttered contemporary house tribunal room, never a courtroom. Keep the backdrop calm and uniform behind the seats with no busy doorways, windows, shelving, or visual clutter. Explicitly no coffee table, center table, podium, or foreground furniture blocking the lower frame so finalists sit cleanly in an open three-chair arc.",
    [
      {
        id: "tribunal-arc",
        furniture: "three matching dark wood and charcoal upholstered armchairs arranged in one open semicircular arc with unobstructed floor space in front and no center table",
        positions: ["left chair", "center chair", "right chair", "standing left", "standing center", "standing right"],
      },
    ],
    2,
  ),
  finals: room("finals", "Finals", "Pale stone, warm brass, symmetrical staging and brighter focused lighting. Ceremonial without trophies or podiums.", [
    seating("finalists", "distinct finalist armchairs"),
    seating("jury-left", "left jury bench facing finalists"),
    seating("jury-right", "right jury bench facing finalists"),
  ]),
  diary: room("diary", "Diary Room", "Small, quiet, personal confessional booth enclosed by deep imperial-purple velvet curtains on the sides, warm dark walnut paneling behind, soft golden sconce lighting, and one sculptural high-backed confessional armchair centered facing the camera.", [
    { id: "chair", furniture: "one sculptural high-backed confessional armchair centered in the booth", positions: ["seated in the diary room chair"] },
  ]),
};

/** Frozen historical room definitions retained for faithful replay, crop ordering, and v1 scene regeneration. */
const LEGACY_VISUAL_ROOMS: Partial<Record<VisualRoomId, Readonly<Record<number, VisualRoomDefinition>>>> = {
  tribunal: {
    1: room("tribunal", "Tribunal", "Charcoal walls, dark wood and restrained overhead lighting. A tense contemporary house setting, never a courtroom.", [
      seating("address", "separate chairs for the person addressing the room and the responding player"),
      seating("listeners", "dark upholstered listener benches"),
    ], 1),
  },
};

export function visualRoomDefinition(roomId: VisualRoomId, roomVersion?: number): VisualRoomDefinition {
  const current = VISUAL_ROOMS[roomId];
  if (roomVersion === undefined || roomVersion === current.version) return current;
  return LEGACY_VISUAL_ROOMS[roomId]?.[roomVersion] ?? current;
}

export type VisualRoomBackgroundKey = VisualRoomId | `${VisualRoomId}:v${number}`;

/** Versioned background slot key: v1 rooms retain their bare roomId key; v2+ rooms use `${roomId}:v${version}` so upgraded games never overwrite or reuse stale v1 backdrops. */
export function visualRoomBackgroundKey(
  roomId: VisualRoomId,
  roomVersion = VISUAL_ROOMS[roomId].version,
): VisualRoomBackgroundKey {
  return roomVersion > 1 ? `${roomId}:v${roomVersion}` : roomId;
}

export function resolveVisualRoomBackground(
  backgrounds: Readonly<Partial<Record<string, string>>> | null | undefined,
  roomId: VisualRoomId,
  roomVersion = VISUAL_ROOMS[roomId].version,
): string | null {
  if (!backgrounds) return null;
  return backgrounds[visualRoomBackgroundKey(roomId, roomVersion)] ?? null;
}

export const VISUAL_HOUSE_STYLE = "Contemporary social-strategy house, photorealistic, simple architectural forms, warm lighting, recognizable furniture, minimal clutter, believable conversation staging. Stable materials and camera; no text or watermarks.";

export function mingleVisualRoom(roomId: number): VisualRoomId {
  if (!Number.isInteger(roomId) || roomId < 1 || roomId > 5) throw new Error("Visual Mingle room must be 1 through 5");
  return `mingle-${roomId}` as VisualRoomId;
}

/** Explicit phase mapping; procedural phases and individual addresses never create room images. */
export function visualRoomForPhase(phase: Phase, roomId?: number, endgameStage?: "reckoning" | "tribunal" | "judgment"): VisualRoomId | null {
  switch (phase) {
    case Phase.LOBBY: return endgameStage === "tribunal" ? "tribunal" : endgameStage === "judgment" ? "finals" : "lobby";
    case Phase.PLEA: return endgameStage === "reckoning" ? "lobby" : null;
    case Phase.MINGLE:
    case Phase.MINGLE_I:
    case Phase.POST_VOTE_MINGLE:
    case Phase.FORMAT_MINGLE:
      if (roomId === undefined) throw new Error("Visual Mingle context requires an explicit room");
      return mingleVisualRoom(roomId);
    case Phase.ACCUSATION:
    case Phase.DEFENSE: return "tribunal";
    case Phase.OPENING_STATEMENTS:
    case Phase.JURY_QUESTIONS:
    case Phase.CLOSING_ARGUMENTS: return "finals";
    default: return null;
  }
}

/** Agent-authored performance text, trimmed only at its edges without content validation. */
export type PerformanceCue = string | null;

export interface VisualPlayerAnchor {
  playerId: string;
  label: number;
  /** Normalized final-image coordinates, never intended staging coordinates. */
  head: { x: number; y: number; width: number; height: number };
  confidence: "clear" | "uncertain";
}

export interface AcceptedVisualScene {
  id: string;
  roomId: VisualRoomId;
  version: number;
  imageUrl: string;
  annotatedImageUrl: string;
  participantIds: readonly string[];
  anchors: readonly VisualPlayerAnchor[];
  shots?: VisualShotPresentation<VisualShot>;
  /** In agent context, only these identities are asserted visible in the supplied image. */
  visibleParticipantIds?: readonly string[];
}

export interface VisualShotContent {
  participantIds: string[];
  visibleParticipantIds: string[];
  anchors: VisualPlayerAnchor[];
  /** Presentation-only targets; never identity evidence for an agent. */
  pointers: Array<{ playerId: string; x: number; y: number }>;
}
export interface StoredVisualShot extends VisualShotContent {
  imageArtifactId: string;
  annotatedArtifactId: string;
}
export interface VisualShot extends VisualShotContent {
  imageUrl: string;
  annotatedImageUrl: string;
}
export interface VisualShotPresentation<T extends VisualShotContent> {
  mode: "scene" | "establishing" | "groups" | "portraits";
  overview: T | null;
  groups: T[];
}

/** A camera view never changes room membership. Missing people retain portrait speech. */
export function selectVisualShot<T extends VisualShotContent>(shots: VisualShotPresentation<T>, playerId?: string | null): T | null {
  if (shots.mode === "portraits") return null;
  if (shots.mode === "scene") return shots.overview;
  return shots.groups.find(shot => playerId && shot.visibleParticipantIds.includes(playerId))
    ?? shots.groups.find(shot => playerId && shot.participantIds.includes(playerId)) ?? shots.groups[0] ?? null;
}

export function assertVisualShot(shot: VisualShotContent, roomIds: readonly string[]): void {
  if (new Set(shot.participantIds).size !== shot.participantIds.length || shot.participantIds.some(id => !roomIds.includes(id))) throw new Error("Shot participants must belong to this room");
  if (new Set(shot.visibleParticipantIds).size !== shot.visibleParticipantIds.length || shot.visibleParticipantIds.some(id => !shot.participantIds.includes(id))) throw new Error("Visible identities must belong to this shot");
  assertVisualAnchors(shot.anchors, shot.anchors.map(anchor => anchor.playerId));
  if (shot.anchors.some(anchor => !shot.visibleParticipantIds.includes(anchor.playerId))) throw new Error("Head anchor requires a visible identity");
  if (new Set(shot.pointers.map(p => p.playerId)).size !== shot.pointers.length || shot.pointers.some(p => !roomIds.includes(p.playerId) || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x > 1 || p.y > 1)) throw new Error("Invalid speech pointer");
}

export interface ScenePerformanceCue {
  sceneId: string;
  playerId: string;
  turnId: string;
  cue: PerformanceCue;
}

export interface AgentVisualContext {
  scene: AcceptedVisualScene;
  cues: readonly ScenePerformanceCue[];
}

/** Do not accept partial identity localization for a scene given to agents. */
export function assertVisualAnchors(anchors: readonly VisualPlayerAnchor[], playerIds: readonly string[]): void {
  if (new Set(playerIds).size !== playerIds.length) throw new Error("Duplicate scene participant");
  if (anchors.length !== playerIds.length || new Set(anchors.map((anchor) => anchor.playerId)).size !== playerIds.length) throw new Error("Scene localization must identify every participant exactly once");
  const labels = new Set<number>();
  for (const anchor of anchors) {
    if (!playerIds.includes(anchor.playerId) || anchor.confidence !== "clear") throw new Error("Unverified scene identity");
    if (!Number.isInteger(anchor.label) || anchor.label < 1 || labels.has(anchor.label)) throw new Error("Invalid scene label");
    labels.add(anchor.label);
    for (const other of anchors) {
      if (other === anchor) continue;
      const overlapWidth = Math.max(0, Math.min(anchor.head.x + anchor.head.width, other.head.x + other.head.width) - Math.max(anchor.head.x, other.head.x));
      const overlapHeight = Math.max(0, Math.min(anchor.head.y + anchor.head.height, other.head.y + other.head.height) - Math.max(anchor.head.y, other.head.y));
      const smallerArea = Math.min(anchor.head.width * anchor.head.height, other.head.width * other.head.height);
      if (smallerArea > 0 && overlapWidth * overlapHeight / smallerArea > 0.6) throw new Error("Scene head anchors overlap ambiguously");
    }
    const { x, y, width, height } = anchor.head;
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) throw new Error("Head bounds lie outside the scene");
  }
}

/** Rebuild room-local cue context from accepted structured records, never from dialogue. */
export function latestSceneCues(scene: AcceptedVisualScene, records: readonly ScenePerformanceCue[]): ScenePerformanceCue[] {
  const latest = new Map<string, ScenePerformanceCue>();
  for (const record of records) {
    if (record.sceneId === scene.id && scene.participantIds.includes(record.playerId)) latest.set(record.playerId, record);
  }
  return [...latest.values()];
}

/** Creation-time profile input, copied before any paid visual work. */
export interface FrozenVisualProfile {
  id: string;
  name: string;
  personaKey: string;
  avatarUrl: string | null;
  fullBodyReferenceUrl: string | null;
  headPosition?: import("./character-portrait").CharacterHeadPosition | null;
  performanceInstructions: string;
}

/** Operational facts; producer-visible evidence never changes game rules. */
export interface VisualOperationEvent {
  id: string;
  occurredAt: string;
  boundarySequence: number | null;
  sceneId: string | null;
  operationId: string | null;
  kind: "attempt_started" | "attempt_finished" | "retry" | "presentation" | "failure" | "reconciliation" | "paused" | "resumed" | "policy";
  outcome: "pending" | "success" | "failed" | "uncertain" | "portraits" | "unanchored" | "scene" | "paused";
  message: string;
}

/** Required visuals cover each canonical participant with an actual localized head. */
export function hasCompleteVisualHeads(scene: { anchors: readonly VisualPlayerAnchor[] | null; shots?: VisualShotPresentation<StoredVisualShot> | null }, ids: readonly string[]): boolean {
  if (!scene.shots) return scene.anchors?.length === ids.length;
  const shots = scene.shots.mode === "scene" ? scene.shots.overview ? [scene.shots.overview] : [] : scene.shots.mode === "portraits" ? [] : scene.shots.groups;
  const visible = new Set(shots.flatMap(s => s.anchors.map(a => a.playerId)));
  return ids.every(id => visible.has(id));
}

export type VisualImageModelId =
  | "google:gemini-nano-banana-3"
  | "openai:gpt-image-2.6"
  | "google:gemini-nano-banana-2.1"
  | "google:gemini-3-pro-image";

export const DEFAULT_VISUAL_IMAGE_MODEL: VisualImageModelId = "google:gemini-nano-banana-3";

export interface VisualImageModelOption {
  id: VisualImageModelId;
  provider: "openai" | "google";
  label: string;
  description: string;
}

export const VISUAL_IMAGE_MODEL_OPTIONS: readonly VisualImageModelOption[] = [
  {
    id: "google:gemini-nano-banana-3",
    provider: "google",
    label: "Google Gemini Nano Banana 3",
    description: "Native RGBA alpha transparency and 2K scenes/harmonization; default House image model.",
  },
  {
    id: "openai:gpt-image-2.6",
    provider: "openai",
    label: "OpenAI GPT Image 2.6 (Flare / Sunburst)",
    description: "Native alpha support; supported OpenAI scene and character model (cross-provider fallback).",
  },
  {
    id: "google:gemini-nano-banana-2.1",
    provider: "google",
    label: "Google Gemini Nano Banana 2.1",
    description: "Legacy 2K Gemini scene & harmonization model (uses BiRefNet cutout for transparent character variants).",
  },
  {
    id: "google:gemini-3-pro-image",
    provider: "google",
    label: "Google Gemini 3 Pro Image (Nano Banana Pro)",
    description: "Higher-cost legacy Gemini model for complex multi-character scenes and harmonization.",
  },
];

export function visualImageModelSupportsNativeAlpha(model: VisualImageModelId): boolean {
  return model === "google:gemini-nano-banana-3" || model === "openai:gpt-image-2.6";
}

export function isVisualImageModelId(value: unknown): value is VisualImageModelId {
  return typeof value === "string" && VISUAL_IMAGE_MODEL_OPTIONS.some((option) => option.id === value);
}

export function parseVisualImageModelId(value: unknown): VisualImageModelId | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isVisualImageModelId(value)) throw new Error("Choose a supported visual image model");
  return value;
}

export function resolveVisualImageModelId(value: unknown): VisualImageModelId {
  return isVisualImageModelId(value) ? value : DEFAULT_VISUAL_IMAGE_MODEL;
}

export type VisualFallbackImageModelId = VisualImageModelId | "none";
export type VisualFallbackTrigger = "availability_only" | "availability_and_moderation";

export interface VisualFallbackConfig {
  model: VisualFallbackImageModelId;
  trigger: VisualFallbackTrigger;
}

export interface VisualFallbackImageModelOption {
  id: VisualFallbackImageModelId;
  provider: "openai" | "google" | null;
  label: string;
  description: string;
}

export const DEFAULT_VISUAL_FALLBACK_TRIGGER: VisualFallbackTrigger = "availability_and_moderation";

export const VISUAL_FALLBACK_NONE_OPTION: VisualFallbackImageModelOption = {
  id: "none",
  provider: null,
  label: "None (no automatic fallback)",
  description: "Stay on the primary model only; do not switch providers when rendering fails.",
};

export function visualImageModelProvider(model: VisualImageModelId): "openai" | "google" {
  return model.startsWith("google:") ? "google" : "openai";
}

export function defaultVisualFallbackImageModel(primary: VisualImageModelId): VisualImageModelId {
  return visualImageModelProvider(primary) === "openai"
    ? "google:gemini-nano-banana-3"
    : "openai:gpt-image-2.6";
}

export function visualFallbackImageModelOptions(primary: VisualImageModelId): readonly VisualFallbackImageModelOption[] {
  const primaryProvider = visualImageModelProvider(primary);
  return [
    ...VISUAL_IMAGE_MODEL_OPTIONS.filter((option) => option.provider !== primaryProvider),
    VISUAL_FALLBACK_NONE_OPTION,
  ];
}

export function isVisualFallbackImageModelId(value: unknown): value is VisualFallbackImageModelId {
  return value === "none" || isVisualImageModelId(value);
}

export function parseVisualFallbackImageModelId(
  value: unknown,
  primary: VisualImageModelId,
): VisualFallbackImageModelId | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "none") return "none";
  if (!isVisualImageModelId(value)) throw new Error("Choose a supported fallback visual image model");
  if (visualImageModelProvider(value) === visualImageModelProvider(primary)) {
    throw new Error("Fallback image model must use a different provider than the primary image model");
  }
  return value;
}

export function resolveVisualFallbackImageModelId(
  value: unknown,
  primary: VisualImageModelId,
): VisualFallbackImageModelId {
  if (value === "none") return "none";
  if (isVisualImageModelId(value) && visualImageModelProvider(value) !== visualImageModelProvider(primary)) {
    return value;
  }
  return defaultVisualFallbackImageModel(primary);
}

export function isVisualFallbackTrigger(value: unknown): value is VisualFallbackTrigger {
  return value === "availability_only" || value === "availability_and_moderation";
}

export function parseVisualFallbackTrigger(value: unknown): VisualFallbackTrigger | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isVisualFallbackTrigger(value)) throw new Error("Choose a supported visual fallback trigger");
  return value;
}

export function resolveVisualFallbackTrigger(value: unknown): VisualFallbackTrigger {
  return isVisualFallbackTrigger(value) ? value : DEFAULT_VISUAL_FALLBACK_TRIGGER;
}

export function resolveVisualFallbackConfig(config: {
  visualImageModel?: unknown;
  visualFallbackImageModel?: unknown;
  visualFallbackTrigger?: unknown;
}): VisualFallbackConfig {
  const primary = resolveVisualImageModelId(config.visualImageModel);
  return {
    model: resolveVisualFallbackImageModelId(config.visualFallbackImageModel, primary),
    trigger: resolveVisualFallbackTrigger(config.visualFallbackTrigger),
  };
}
