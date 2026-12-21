import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import {
  PRODUCTION_LABELS,
  SPEECH_LABELS,
  THINKING_LABELS,
  decodeProductionSelection,
  selectProductionMoments,
  validateProductionTags,
  type ProductionAudience,
  type ProductionGameKind,
  type ProductionKindPolicy,
  type ProductionLabel,
  type ProductionRecipe,
  type ProductionSelection,
  type ProductionTags,
} from "@influence/engine/production-moments";
import {
  decodeProductionCopy,
  decodeProductionExport,
  stableProductionJson,
  type ProductionExportDescriptor,
} from "@influence/engine/production-moments/export";
import type { ProductionRecording } from "@influence/engine/production-moments/recordings";
import {
  decodeProductionFrameRange,
  decodeProductionSettings,
  parseTimingProfile,
  type ProductionBoardMode,
  type ProductionFrameRange,
  type ProductionPresentationSettings,
  type TimingProfile,
} from "@influence/engine/production-moments/settings";
import { buildPuzzlerExportCues } from "../../components/games/puzzler/puzzler-cues";
import { sha256 } from "./assets";
import { recordingIdentity } from "./generated-audio";
import type { PresentationMoment } from "./presentation";
import {
  bindInfluenceProductionPresentation,
  bindWerewolfProductionPresentation,
} from "./production-presentation";
import {
  loadProductionReplaySource,
  type LoadedProductionReplay,
} from "./production-source";
import type { ReadReplayJson } from "./source";

export const REPLAY_EXPORT_CLI_OPTIONS = {
  "api-base-url": { type: "string" },
  "web-base-url": { type: "string" },
  selection: { type: "string" },
  "fetch-selection": { type: "string" },
  cloud: { type: "boolean" },
  "request-key": { type: "string" },
  audience: { type: "string" },
  thinking: { type: "string" },
  "thinking-labels": { type: "string" },
  speech: { type: "string" },
  "speech-labels": { type: "string" },
  base: { type: "string" },
  tag: { type: "string", multiple: true },
  "include-id": { type: "string", multiple: true },
  "exclude-id": { type: "string", multiple: true },
  "exclude-label": { type: "string", multiple: true },
  opening: { type: "string" },
  result: { type: "string" },
  "board-mode": { type: "string" },
  title: { type: "string" },
  output: { type: "string" },
  bundle: { type: "string" },
  inspect: { type: "boolean" },
  overwrite: { type: "boolean" },
  help: { type: "boolean" },
  timing: { type: "string" },
  "speech-manifest": { type: "string" },
  music: { type: "string" },
  volume: { type: "string" },
  width: { type: "string" },
  height: { type: "string" },
  fps: { type: "string" },
  "reduced-motion": { type: "boolean" },
  "from-cue": { type: "string" },
  "until-cue": { type: "string" },
  "from-frame": { type: "string" },
  "until-frame": { type: "string" },
} as const;

export type ReplayExportCliValues = ReturnType<
  typeof parseArgs<{ options: typeof REPLAY_EXPORT_CLI_OPTIONS; allowPositionals: true; strict: true }>
>["values"];

export const FETCH_ONLY_FLAGS = [
  "thinking-labels",
  "speech",
  "speech-labels",
  "base",
  "tag",
  "include-id",
  "exclude-id",
  "exclude-label",
  "opening",
  "result",
  "board-mode",
  "title",
] as const;

export interface FetchSelectionRecipeOptions {
  thinking?: "off" | "on" | "smart";
  thinkingLabels?: readonly ProductionLabel[];
  speech?: "all" | "none";
  speechLabels?: readonly ProductionLabel[];
  base?: "full" | "empty";
  tags?: readonly string[];
  includeIds?: readonly string[];
  excludeIds?: readonly string[];
  excludeLabels?: readonly ProductionLabel[];
  opening?: "on" | "off";
  result?: "on" | "off";
}

export interface FetchSelectionPresentationOptions {
  width: number;
  height: number;
  fps: number;
  music: boolean;
  volume: number;
  reducedMotion: boolean;
  profile: TimingProfile;
  boardMode?: ProductionBoardMode;
  range?: ProductionFrameRange;
}

export interface ParsedFetchSelectionCliOptions {
  gameIdOrSlug: string;
  fetchSelectionPath: string;
  audience?: ProductionAudience;
  recipe: FetchSelectionRecipeOptions;
  width: number;
  height: number;
  fps: number;
  music: boolean;
  volume: number;
  reducedMotion: boolean;
  boardMode?: ProductionBoardMode;
  title?: string;
  range?: ProductionFrameRange;
}

export interface ProductionGameEntry {
  id: string;
  slug: string;
  gameKind: string;
}

export interface FetchSelectionResult {
  descriptor: ProductionExportDescriptor;
  entry: ProductionGameEntry;
  loaded: LoadedProductionReplay;
}

export function sanitizeProductionRecipe(recipe: ProductionRecipe): ProductionRecipe {
  const scopes = recipe.scopes?.length ? recipe.scopes : undefined;
  const includeIds = recipe.includeIds?.length ? [...new Set(recipe.includeIds)] : undefined;
  const excludeIds = recipe.excludeIds?.length ? [...new Set(recipe.excludeIds)] : undefined;
  const excludeLabels = recipe.excludeLabels?.length ? [...new Set(recipe.excludeLabels)] : undefined;
  return {
    mode: "recipe",
    thinking: recipe.thinking,
    base: recipe.base,
    policies: recipe.policies,
    ...(scopes ? { scopes } : {}),
    ...(includeIds ? { includeIds } : {}),
    ...(excludeIds ? { excludeIds } : {}),
    ...(excludeLabels ? { excludeLabels } : {}),
  };
}

function parseCsvItems(values: readonly string[] | string | undefined, flag: string): string[] {
  if (values === undefined) return [];
  const rawList = Array.isArray(values) ? values : [values];
  const items: string[] = [];
  for (const raw of rawList) {
    for (const piece of raw.split(",")) {
      const trimmed = piece.trim();
      if (!trimmed) throw new Error(`--${flag} must not contain empty values`);
      items.push(trimmed);
    }
  }
  return items;
}

function parseLabelList(
  values: readonly string[] | string | undefined,
  allowed: readonly ProductionLabel[],
  flag: string,
): ProductionLabel[] {
  const items = parseCsvItems(values, flag);
  if (items.length === 0) {
    throw new Error(`--${flag} requires at least one label (${allowed.join(", ")})`);
  }
  const seen = new Set<ProductionLabel>();
  const labels: ProductionLabel[] = [];
  for (const item of items) {
    if (!allowed.includes(item as ProductionLabel)) {
      throw new Error(`Invalid --${flag} value "${item}"; expected one of: ${allowed.join(", ")}`);
    }
    const label = item as ProductionLabel;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

function parseOnOff(value: string | undefined, flag: string): "on" | "off" | undefined {
  if (value === undefined) return undefined;
  if (value !== "on" && value !== "off") {
    throw new Error(`--${flag} must be on or off`);
  }
  return value;
}

function parseNonNegativeFrame(value: string | undefined, flag: "from-frame" | "until-frame"): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--${flag} must be a non-negative integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`--${flag} must be a non-negative integer`);
  }
  return parsed;
}

function parseFiniteNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  return Number(trimmed);
}

export function parseReplayExportArgs(argv: readonly string[]) {
  return parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    options: REPLAY_EXPORT_CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  });
}

export function assertNoFetchOnlyFlagsWithoutFetch(args: ReplayExportCliValues): void {
  if (args["fetch-selection"] !== undefined) return;
  for (const flag of FETCH_ONLY_FLAGS) {
    const value = args[flag];
    if (value !== undefined && (!Array.isArray(value) || value.length > 0)) {
      throw new Error(`--${flag} requires --fetch-selection`);
    }
  }
  if (args.thinking === "smart") {
    throw new Error("--thinking smart requires --fetch-selection");
  }
}

export function parseFetchSelectionCliOptions(
  args: ReplayExportCliValues,
  positionals: readonly string[],
): ParsedFetchSelectionCliOptions {
  const fetchSelectionPath = args["fetch-selection"];
  if (!fetchSelectionPath || !fetchSelectionPath.endsWith(".json")) {
    throw new Error("--fetch-selection requires a .json path");
  }
  if (args.selection || args.bundle) {
    throw new Error("--fetch-selection cannot be combined with --selection or --bundle");
  }
  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error("--fetch-selection requires a single game slug or ID");
  }
  if (args["speech-manifest"]) {
    throw new Error("--speech-manifest cannot be combined with --fetch-selection; import local recordings in Studio");
  }
  if (!args.output) {
    if (args.inspect || args.cloud || args["request-key"] || args["from-cue"] || args["until-cue"]) {
      throw new Error("--inspect, --cloud, --request-key, --from-cue, and --until-cue require --output");
    }
  } else {
    if (!args.output.endsWith(".mp4")) {
      throw new Error("--output requires an .mp4 path");
    }
    if (args.cloud && (!args["request-key"] || args.inspect)) {
      throw new Error("Cloud rendering requires --request-key and cannot be combined with --inspect");
    }
  }

  let audience: ProductionAudience | undefined;
  if (args.audience !== undefined) {
    if (!["public", "mystery", "omniscient"].includes(args.audience)) {
      throw new Error("Invalid audience; expected public, mystery, or omniscient");
    }
    audience = args.audience as ProductionAudience;
  }

  let thinking: "off" | "on" | "smart" | undefined;
  if (args.thinking !== undefined) {
    if (!["off", "on", "smart"].includes(args.thinking)) {
      throw new Error("--thinking must be off, on, or smart");
    }
    thinking = args.thinking as "off" | "on" | "smart";
  }

  const thinkingLabels = args["thinking-labels"] !== undefined
    ? parseLabelList(args["thinking-labels"], THINKING_LABELS, "thinking-labels")
    : undefined;

  let speech: "all" | "none" | undefined;
  if (args.speech !== undefined) {
    if (!["all", "none"].includes(args.speech)) {
      throw new Error("--speech must be all or none");
    }
    speech = args.speech as "all" | "none";
  }

  const speechLabels = args["speech-labels"] !== undefined
    ? parseLabelList(args["speech-labels"], SPEECH_LABELS, "speech-labels")
    : undefined;

  let base: "full" | "empty" | undefined;
  if (args.base !== undefined) {
    if (!["full", "empty"].includes(args.base)) {
      throw new Error("--base must be full or empty");
    }
    base = args.base as "full" | "empty";
  }

  const allLabels = Object.keys(PRODUCTION_LABELS) as ProductionLabel[];
  const excludeLabels = args["exclude-label"]?.length
    ? parseLabelList(args["exclude-label"], allLabels, "exclude-label")
    : undefined;

  const includeIds = args["include-id"]?.length
    ? parseCsvItems(args["include-id"], "include-id")
    : undefined;
  const excludeIds = args["exclude-id"]?.length
    ? parseCsvItems(args["exclude-id"], "exclude-id")
    : undefined;

  const opening = parseOnOff(args.opening, "opening");
  const result = parseOnOff(args.result, "result");

  let boardMode: ProductionBoardMode | undefined;
  if (args["board-mode"] !== undefined) {
    if (!["auto", "show", "hide"].includes(args["board-mode"])) {
      throw new Error("--board-mode must be auto, show, or hide");
    }
    boardMode = args["board-mode"] as ProductionBoardMode;
  }

  const musicRaw = parseOnOff(args.music, "music");
  const music = musicRaw !== "off";
  const width = parseFiniteNumber(args.width, 1920);
  const height = parseFiniteNumber(args.height, 1080);
  const fps = parseFiniteNumber(args.fps, 30);
  const volume = parseFiniteNumber(args.volume, 0.3);

  const fromFrame = parseNonNegativeFrame(args["from-frame"], "from-frame");
  const untilFrame = parseNonNegativeFrame(args["until-frame"], "until-frame");
  let range: ProductionFrameRange | undefined;
  if (fromFrame !== undefined || untilFrame !== undefined) {
    if (fromFrame === undefined || untilFrame === undefined) {
      throw new Error("Specify both --from-frame and --until-frame when freezing a frame range");
    }
    range = decodeProductionFrameRange({ fromFrame, untilFrame });
  }

  // Validate presentation settings early before making network calls.
  decodeProductionSettings({
    width,
    height,
    fps,
    reducedMotion: Boolean(args["reduced-motion"]),
    music,
    volume,
    profile: parseTimingProfile({}),
    ...(boardMode !== undefined ? { boardMode } : {}),
    ...(range !== undefined ? { range } : {}),
  });

  if (args.title !== undefined) {
    decodeProductionCopy({ title: args.title });
  }

  const recipe: FetchSelectionRecipeOptions = {
    ...(thinking !== undefined ? { thinking } : {}),
    ...(thinkingLabels ? { thinkingLabels } : {}),
    ...(speech !== undefined ? { speech } : {}),
    ...(speechLabels ? { speechLabels } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(args.tag?.length ? { tags: args.tag } : {}),
    ...(includeIds?.length ? { includeIds } : {}),
    ...(excludeIds?.length ? { excludeIds } : {}),
    ...(excludeLabels?.length ? { excludeLabels } : {}),
    ...(opening !== undefined ? { opening } : {}),
    ...(result !== undefined ? { result } : {}),
  };

  // Validate selection structure early before making network calls.
  buildProductionSelectionFromCli(recipe);

  return {
    gameIdOrSlug: positionals[0]!,
    fetchSelectionPath,
    ...(audience !== undefined ? { audience } : {}),
    recipe,
    width,
    height,
    fps,
    music,
    volume,
    reducedMotion: Boolean(args["reduced-motion"]),
    ...(boardMode !== undefined ? { boardMode } : {}),
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(range !== undefined ? { range } : {}),
  };
}

export function buildProductionSelectionFromCli(options: FetchSelectionRecipeOptions): ProductionSelection {
  if (options.tags && options.tags.length > 0) {
    if (
      options.base !== undefined ||
      options.thinkingLabels !== undefined ||
      options.speech !== undefined ||
      options.speechLabels !== undefined ||
      options.includeIds !== undefined ||
      options.excludeIds !== undefined ||
      options.excludeLabels !== undefined ||
      options.thinking === "smart"
    ) {
      throw new Error(
        "--tag cannot be combined with recipe flags (--base, --thinking smart, --thinking-labels, --speech, --speech-labels, --include-id, --exclude-id, --exclude-label)",
      );
    }
    const predicate: Record<string, string> = {};
    for (const raw of options.tags) {
      const separator = raw.indexOf("=");
      if (separator <= 0 || separator === raw.length - 1) {
        throw new Error(`Invalid --tag "${raw}"; expected key=value`);
      }
      const key = raw.slice(0, separator);
      const value = raw.slice(separator + 1);
      if (Object.hasOwn(predicate, key)) {
        throw new Error(`Duplicate --tag key "${key}"`);
      }
      predicate[key] = value;
    }
    if (options.opening === "off" || options.result === "off") {
      throw new Error(
        "--opening off and --result off are not supported with --tag because tagged cuts only control forced inclusion; use recipe mode with --exclude-id instead",
      );
    }
    const validatedPredicate = validateProductionTags(predicate, true);
    return decodeProductionSelection({
      mode: "tagged",
      thinking: options.thinking === "on",
      predicate: validatedPredicate,
      ...(options.opening !== undefined ? { includeOpening: options.opening === "on" } : {}),
      ...(options.result !== undefined ? { includeResult: options.result === "on" } : {}),
    });
  }

  if (options.thinking !== undefined && options.thinkingLabels !== undefined) {
    throw new Error("Specify either --thinking or --thinking-labels, not both");
  }
  if (options.speech !== undefined && options.speechLabels !== undefined) {
    throw new Error("Specify either --speech or --speech-labels, not both");
  }

  const base = options.base ?? "full";
  const policies: Partial<Record<keyof ProductionRecipe["policies"], ProductionKindPolicy>> = {};

  let thinking = false;
  if (options.thinkingLabels && options.thinkingLabels.length > 0) {
    thinking = true;
    policies.thinking = { mode: "any", labels: [...options.thinkingLabels] };
  } else if (options.thinking === "smart") {
    thinking = true;
    policies.thinking = { mode: "any", labels: ["smart"] };
  } else if (options.thinking === "on") {
    thinking = true;
    policies.thinking = { mode: "all" };
  } else {
    thinking = false;
    policies.thinking = { mode: "none" };
  }

  if (options.speechLabels && options.speechLabels.length > 0) {
    policies.speech = { mode: "any", labels: [...options.speechLabels] };
  } else if (options.speech === "all") {
    policies.speech = { mode: "all" };
  } else if (options.speech === "none") {
    policies.speech = { mode: "none" };
  } else if (base === "full") {
    policies.speech = { mode: "all" };
  }

  if (options.opening !== undefined) {
    policies.opening = { mode: options.opening === "on" ? "all" : "none" };
  }
  if (options.result !== undefined) {
    policies.result = { mode: options.result === "on" ? "all" : "none" };
  }

  const sanitized = sanitizeProductionRecipe({
    mode: "recipe",
    thinking,
    base,
    policies,
    ...(options.includeIds?.length ? { includeIds: options.includeIds } : {}),
    ...(options.excludeIds?.length ? { excludeIds: options.excludeIds } : {}),
    ...(options.excludeLabels?.length ? { excludeLabels: options.excludeLabels } : {}),
  });
  return decodeProductionSelection(sanitized);
}

export function resolveFetchAudience(
  gameKind: ProductionGameKind,
  rawAudience: ProductionAudience | undefined,
  thinking: boolean,
): ProductionAudience {
  if (gameKind === "influence") {
    if (rawAudience !== undefined) {
      throw new Error("--audience applies only to Werewolf and Puzzler");
    }
    return "public";
  }
  if (gameKind === "werewolf") {
    const audience = rawAudience ?? "mystery";
    if (audience !== "mystery" && audience !== "omniscient") {
      throw new Error("Werewolf --audience must be mystery or omniscient");
    }
    if (audience === "mystery" && thinking) {
      throw new Error("Mystery cannot include private thinking; pass --audience omniscient");
    }
    return audience;
  }
  const audience = rawAudience ?? "public";
  if (audience !== "public" && audience !== "omniscient") {
    throw new Error("Puzzler --audience must be public or omniscient");
  }
  if (audience === "public" && thinking) {
    throw new Error("Puzzler public audience excludes private thinking; pass --audience omniscient");
  }
  return audience;
}

export function buildFetchPresentationSettings(
  gameKind: ProductionGameKind,
  options: FetchSelectionPresentationOptions,
): ProductionPresentationSettings {
  if (options.boardMode !== undefined && gameKind !== "puzzler") {
    throw new Error("--board-mode applies only to Puzzler");
  }
  const boardMode = gameKind === "puzzler" ? (options.boardMode ?? "auto") : undefined;
  return decodeProductionSettings({
    width: options.width,
    height: options.height,
    fps: options.fps,
    reducedMotion: options.reducedMotion,
    music: options.music,
    volume: options.volume,
    profile: options.profile,
    ...(boardMode !== undefined ? { boardMode } : {}),
    ...(options.range !== undefined ? { range: options.range } : {}),
  });
}

export async function bindPublishedRecordingsForSelection(input: {
  loaded: LoadedProductionReplay;
  selectedIds: readonly string[];
  publication: PublishedAudioTrack | null;
  boardMode?: ProductionBoardMode;
}): Promise<ProductionRecording[]> {
  const { loaded, selectedIds, publication, boardMode } = input;
  if (!publication || publication.clips.length === 0) return [];
  const selectedSet = new Set(selectedIds);
  const clipsByMoment = new Map<string, PublishedAudioTrack["clips"][number]>();
  for (const clip of publication.clips) {
    if (!selectedSet.has(clip.momentId)) continue;
    if (!Number.isFinite(clip.durationMs) || clip.durationMs <= 0) {
      throw new Error(`Generated audio clip has invalid duration: ${clip.momentId}`);
    }
    clipsByMoment.set(clip.momentId, clip);
  }
  if (clipsByMoment.size === 0) return [];

  const source = loaded.source;
  const moments: PresentationMoment[] =
    source.kind === "werewolf"
      ? await bindWerewolfProductionPresentation({
          source,
          catalog: loaded.catalog,
          provenance: loaded.provenance,
          thoughts: loaded.thoughts,
        })
      : source.kind === "puzzler"
        ? (() => {
            const ids = loaded.catalog.moments.map((moment) => moment.id);
            const puzzlerCues = buildPuzzlerExportCues(source.puzzlerSource, {
              selectedIds: ids,
              thinking: false,
              boardMode: boardMode ?? "auto",
            });
            return loaded.catalog.moments.map((moment, index) => ({
              id: moment.id,
              segments: [{ ...puzzlerCues[index]!, momentId: moment.id }],
            }));
          })()
        : await bindInfluenceProductionPresentation({
            source,
            catalog: loaded.catalog,
            thoughts: loaded.acceptedThoughts,
          });

  const recordings: ProductionRecording[] = [];
  for (const moment of moments) {
    const clip = clipsByMoment.get(moment.id);
    if (!clip) continue;
    const candidates = moment.segments.filter((cue) => recordingIdentity(cue));
    if (candidates.length !== 1) {
      throw new Error(`Audio moment lacks one unambiguous accepted line: ${moment.id}`);
    }
    const cue = candidates[0]!;
    const identity = recordingIdentity(cue)!;
    if (identity.speakerId !== clip.speakerId) {
      throw new Error("Generated audio text or speaker changed");
    }
    if (sha256(cue.speech?.recordingText ?? identity.text) !== clip.textHash) {
      throw new Error("Generated audio text or speaker changed");
    }
    recordings.push({
      momentId: moment.id,
      messageId: identity.messageId,
      speakerId: clip.speakerId,
      textHash: clip.textHash,
      sha256: clip.sha256,
      durationMs: clip.durationMs,
      versionId: clip.versionId,
    });
  }
  return recordings;
}

export function verifyFrozenDescriptor(raw: unknown, expectedGameId?: string): ProductionExportDescriptor {
  const descriptor = decodeProductionExport(raw);
  const { hash, ...frozen } = descriptor;
  const computed = `sha256:${sha256(stableProductionJson(frozen))}`;
  if (hash !== computed) {
    throw new Error("Frozen selection checksum mismatch");
  }
  if (expectedGameId && descriptor.gameId !== expectedGameId) {
    throw new Error("Frozen selection belongs to another game");
  }
  if (!descriptor.momentIds.length) {
    throw new Error("Selected cut is empty; adjust filters or tag moments before exporting");
  }
  return descriptor;
}

export async function fetchAndFreezeProductionSelection(input: {
  gameIdOrSlug: string;
  audience?: ProductionAudience;
  recipe: FetchSelectionRecipeOptions;
  settings: FetchSelectionPresentationOptions;
  title?: string;
  read: ReadReplayJson;
  postSelection: (gameId: string, body: Record<string, unknown>) => Promise<unknown>;
  loadSource?: typeof loadProductionReplaySource;
  bindRecordings?: typeof bindPublishedRecordingsForSelection;
}): Promise<FetchSelectionResult> {
  const selection = buildProductionSelectionFromCli(input.recipe);
  const entry = await input.read<ProductionGameEntry>(
    `/api/game-entries/${encodeURIComponent(input.gameIdOrSlug)}`,
  );
  if (!isOrdinaryGameKind(entry.gameKind) && entry.gameKind !== "puzzler") {
    throw new Error("This exporter supports Influence, Werewolf, and Puzzler");
  }
  const gameKind = entry.gameKind as ProductionGameKind;
  const audience = resolveFetchAudience(gameKind, input.audience, selection.thinking);
  const settings = buildFetchPresentationSettings(gameKind, input.settings);
  const sourceThinking = selection.thinking;

  const loadSource = input.loadSource ?? loadProductionReplaySource;
  const loaded = await loadSource(input.read, {
    gameId: entry.id,
    gameKind,
    audience,
    thinking: sourceThinking,
  });
  if (loaded.status !== "completed") {
    throw new Error("Export requires a completed game; paused snapshots are preview-only");
  }

  if (selection.mode === "recipe") {
    const catalogIds = new Set(loaded.catalog.moments.map((moment) => moment.id));
    const unknownIds = [
      ...(selection.includeIds ?? []),
      ...(selection.excludeIds ?? []),
    ].filter((id) => !catalogIds.has(id));
    if (unknownIds.length > 0) {
      throw new Error(`Unknown moment ID(s) not in game catalog: ${unknownIds.join(", ")}`);
    }
  }

  const annotationsMap: Record<string, ProductionTags> = Object.fromEntries(
    loaded.annotations.map((row) => [row.momentId, row.tags]),
  );
  const expectedMomentIds = selectProductionMoments(
    loaded.catalog,
    selection,
    annotationsMap,
  ).map((moment) => moment.id);
  if (expectedMomentIds.length === 0) {
    throw new Error("Selected cut is empty; adjust filters or tag moments before freezing");
  }

  const publication = await input.read<PublishedAudioTrack | null>(
    `/api/admin/production/games/${encodeURIComponent(entry.id)}/audio/manifest?audience=${audience}&thinking=${sourceThinking ? "on" : "off"}`,
  );
  const bindRecordings = input.bindRecordings ?? bindPublishedRecordingsForSelection;
  const recordings = await bindRecordings({
    loaded,
    selectedIds: expectedMomentIds,
    publication,
    boardMode: settings.boardMode,
  });

  const copy = decodeProductionCopy({
    title: input.title ?? loaded.title ?? entry.slug,
  });

  const requestBody: Record<string, unknown> = {
    snapshot: loaded.snapshot,
    audience,
    thinking: sourceThinking,
    selection,
    expectedMomentIds,
    recordings,
    settings,
    copy,
  };

  const rawDescriptor = await input.postSelection(entry.id, requestBody);
  const descriptor = verifyFrozenDescriptor(rawDescriptor, entry.id);
  return { descriptor, entry, loaded };
}

export async function saveProductionSelectionFile(
  filePath: string,
  descriptor: ProductionExportDescriptor,
  overwrite: boolean,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  try {
    await writeFile(filePath, `${JSON.stringify(descriptor, null, 2)}\n`, {
      encoding: "utf8",
      flag: overwrite ? "w" : "wx",
    });
  } catch (error) {
    if (
      !overwrite
      && typeof error === "object"
      && error !== null
      && "code" in error
      && (error as { code?: unknown }).code === "EEXIST"
    ) {
      throw new Error("Selection output exists; choose another path or --overwrite");
    }
    throw error;
  }
}
