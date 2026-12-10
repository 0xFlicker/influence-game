import { parseReplayAudience, parseReplayCursor, parseReplaySequenceParam, type ReplayAudience } from "@influence/engine/game-links";
import { parseReplayShare, REPLAY_SHARE_KEYS, type ReplayShareState } from "@influence/engine/replay-share-state";
import type { PublishedHouseCut } from "@influence/engine/house-cuts/publication";
export {
  EMBED_ALLOWED_HOST_ORIGINS,
  X_PLAYER_CARD_FRAME_ANCESTORS,
  parseExtraEmbedOrigins,
  allowedEmbedHostOrigins,
  buildEmbedReplayFrameAncestorsCsp,
  buildLegacyPlayerCardFrameAncestorsCsp,
  buildMcpEmbedFrameAncestorsCsp,
  isAllowedEmbedParentOrigin,
} from "./embed-origins";

export type EmbedGameKind = "influence" | "werewolf";
export type EmbedAudience = "public" | ReplayAudience;
export type EmbedTheme = "light" | "dark";
export type EmbedView = "default" | "compact";
export type EmbedChromeMode = "default" | "minimal";
export type EmbedCutsMode = "auto" | "open" | "hidden";
export type EmbedSurface = "web" | "mcp";
export type EmbedSearchParams = Record<string, string | string[] | undefined>;

const PLAYABLE_EMBED_STATUSES = new Set(["completed", "in_progress", "cancelled", "suspended"]);

export function isEmbedPlayableStatus(status: string): boolean {
  return PLAYABLE_EMBED_STATUSES.has(status);
}

export function isEmbedVisibleGame(visibility: string): boolean {
  return visibility === "public" || visibility === "unlisted";
}

export const EMBED_READY_EVENT_TYPE = "thehouse:embed:ready" as const;
export const EMBED_CONFIG_EVENT_TYPE = "thehouse:embed:config" as const;
export const EMBED_STATE_EVENT_TYPE = "thehouse:embed:state" as const;

export interface EmbedReadyMessage {
  type: typeof EMBED_READY_EVENT_TYPE;
  slug: string;
  gameKind: EmbedGameKind;
  title: string;
  canonicalUrl: string;
}

export interface EmbedStateMessage {
  type: typeof EMBED_STATE_EVENT_TYPE;
  slug: string;
  gameKind: EmbedGameKind;
  audience: EmbedAudience;
  sequence?: number;
  cursor?: number;
  round?: number;
  day?: number;
  phase?: string;
  activeCutId?: string;
  cutsCount?: number;
  cutsOpen?: boolean;
  canonicalUrl: string;
}

export interface EmbedJumpConfig {
  cutId?: string;
  sequence?: number;
  cursor?: number;
  step?: number;
  cue?: string;
}

export interface EmbedConfigMessage {
  type: typeof EMBED_CONFIG_EVENT_TYPE;
  theme?: EmbedTheme;
  muted?: boolean;
  cutsOpen?: boolean | "toggle";
  jump?: EmbedJumpConfig;
}

export interface ParsedEmbedReplayParams {
  audience: EmbedAudience;
  cutId?: string;
  startSequence?: number;
  startCursor?: number;
  startStep?: number;
  theme: EmbedTheme;
  view: EmbedView;
  chromeMode: EmbedChromeMode;
  cutsMode: EmbedCutsMode;
  share?: ReplayShareState;
}

export interface CutReplayTarget {
  sequence?: number;
  cursor?: number;
  cue?: string;
  audience?: ReplayAudience;
}

const VALID_CUT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function singleParam(value: string | string[] | undefined, name: string): string | undefined {
  if (Array.isArray(value)) throw new Error(`Invalid replay link: repeated ${name}.`);
  return value;
}

export function parseEmbedTheme(value: string | string[] | undefined): EmbedTheme {
  return value === "light" ? "light" : "dark";
}

export function parseEmbedView(value: string | string[] | undefined): EmbedView {
  return value === "compact" ? "compact" : "default";
}

export function parseEmbedChrome(value: string | string[] | undefined): EmbedChromeMode {
  return value === "minimal" ? "minimal" : "default";
}

export function parseEmbedCutsMode(value: string | string[] | undefined): EmbedCutsMode {
  if (value === "1" || value === "true" || value === "open") return "open";
  if (value === "0" || value === "false" || value === "hidden") return "hidden";
  return "auto";
}

/**
 * Parse and validate `/embed/games/[slug]/replay` query parameters.
 * Rejects malformed playback coordinates/audiences while allowing optional
 * presentation hints (`theme`, `view`, `cuts`) to fall back cleanly.
 */
export function parseEmbedReplayParams(
  search: EmbedSearchParams,
  gameKind: EmbedGameKind,
): ParsedEmbedReplayParams {
  const shareParams = new URLSearchParams();
  for (const key of REPLAY_SHARE_KEYS) {
    const value = singleParam(search[key], key);
    if (value !== undefined) shareParams.set(key, value);
  }
  const share = parseReplayShare(shareParams);

  const rawAudience = singleParam(search.audience, "audience");
  let audience: EmbedAudience;
  if (gameKind === "influence") {
    if (rawAudience !== undefined && rawAudience !== "public") {
      throw new Error("Invalid viewing mode for Influence replay.");
    }
    audience = "public";
  } else {
    const parsedAudience = parseReplayAudience(rawAudience);
    if (parsedAudience === "invalid") {
      throw new Error("Invalid viewing mode for Werewolf replay.");
    }
    audience = parsedAudience ?? "mystery";
  }

  const rawCut = singleParam(search.cut, "cut");
  let cutId: string | undefined;
  if (rawCut !== undefined && rawCut !== "") {
    if (!VALID_CUT_ID_RE.test(rawCut)) {
      throw new Error("Invalid House Cut identifier.");
    }
    cutId = rawCut;
  }

  const rawStep = singleParam(search.step, "step");
  const rawSequence = singleParam(search.sequence, "sequence");
  const rawCursor = singleParam(search.cursor, "cursor");

  let startSequence: number | undefined;
  let startCursor: number | undefined;
  let startStep: number | undefined;

  if (gameKind === "influence") {
    if (rawCursor !== undefined) {
      throw new Error("Cursor is only supported for Werewolf replays.");
    }
    const seqValue = rawSequence ?? rawStep;
    if (seqValue !== undefined) {
      const parsed = parseReplaySequenceParam(seqValue);
      if (parsed === undefined) throw new Error("Invalid replay step.");
      startSequence = parsed;
    }
  } else {
    if (rawSequence !== undefined) {
      throw new Error("Sequence is only supported for Influence replays.");
    }
    if (rawCursor !== undefined) {
      const parsedCursor = parseReplayCursor(rawCursor);
      if (parsedCursor === "invalid") throw new Error("Invalid replay cursor.");
      startCursor = parsedCursor;
      if (rawStep !== undefined) {
        const parsedStep = parseReplaySequenceParam(rawStep);
        if (parsedStep === undefined) throw new Error("Invalid replay step.");
        startStep = parsedStep;
      }
    } else if (rawStep !== undefined) {
      const parsedStepCursor = parseReplayCursor(rawStep);
      if (parsedStepCursor === "invalid") throw new Error("Invalid replay step.");
      startCursor = parsedStepCursor;
    }
  }

  return {
    audience,
    cutId,
    startSequence,
    startCursor,
    startStep,
    theme: parseEmbedTheme(search.theme),
    view: parseEmbedView(search.view),
    chromeMode: parseEmbedChrome(search.chrome),
    cutsMode: parseEmbedCutsMode(search.cuts),
    share,
  };
}

/**
 * Extract canonical replay coordinates from a published House Cut's `replayHref`.
 * Strictly parses canonical `/games/<slug>/replay/...` paths and query params;
 * never infers positions from prose.
 */
export function parseCutReplayTarget(
  replayHref: PublishedHouseCut["replayHref"],
  gameKind: EmbedGameKind,
): CutReplayTarget | null {
  if (!replayHref) return null;
  let url: URL;
  try {
    url = new URL(replayHref, "https://thehouse.game");
  } catch {
    return null;
  }
  const cue = url.searchParams.get("cue") ?? undefined;
  if (gameKind === "influence") {
    const match = url.pathname.match(/^\/games\/[^/]+\/replay\/(\d+)$/);
    if (!match) return cue ? { cue } : null;
    const sequence = parseReplaySequenceParam(match[1]);
    if (sequence === undefined) return null;
    return { sequence, ...(cue ? { cue } : {}) };
  }
  const cursor = parseReplayCursor(url.searchParams.get("cursor") ?? undefined);
  if (cursor === "invalid" || cursor === undefined) return null;
  const audience = parseReplayAudience(url.searchParams.get("audience") ?? undefined);
  return {
    cursor,
    ...(audience && audience !== "invalid" ? { audience } : {}),
    ...(cue ? { cue } : {}),
  };
}

export function buildCanonicalReplayUrl(
  origin: string,
  slug: string,
  gameKind: EmbedGameKind,
  options?: {
    audience?: EmbedAudience;
    sequence?: number;
    cursor?: number;
    cue?: string;
  },
): string {
  const baseOrigin = origin.replace(/\/+$/, "");
  const encodedSlug = encodeURIComponent(slug);
  if (gameKind === "influence") {
    const path =
      options?.sequence !== undefined
        ? `/games/${encodedSlug}/replay/${encodeURIComponent(String(options.sequence))}`
        : `/games/${encodedSlug}/replay`;
    const url = new URL(path, baseOrigin);
    if (options?.cue) url.searchParams.set("cue", options.cue);
    return url.href;
  }
  const url = new URL(`/games/${encodedSlug}/replay`, baseOrigin);
  const audience = options?.audience === "omniscient" ? "omniscient" : "mystery";
  url.searchParams.set("audience", audience);
  if (options?.cursor !== undefined) {
    url.searchParams.set("cursor", String(options.cursor));
  }
  if (options?.cue) url.searchParams.set("cue", options.cue);
  return url.href;
}

export function buildEmbedReadyMessage(input: {
  slug: string;
  gameKind: EmbedGameKind;
  title: string;
  canonicalUrl: string;
}): EmbedReadyMessage {
  return {
    type: EMBED_READY_EVENT_TYPE,
    slug: input.slug,
    gameKind: input.gameKind,
    title: input.title,
    canonicalUrl: input.canonicalUrl,
  };
}

export function buildEmbedStateMessage(input: {
  slug: string;
  gameKind: EmbedGameKind;
  audience: EmbedAudience;
  sequence?: number;
  cursor?: number;
  round?: number;
  day?: number;
  phase?: string;
  activeCutId?: string;
  cutsCount?: number;
  cutsOpen?: boolean;
  canonicalUrl: string;
}): EmbedStateMessage {
  return {
    type: EMBED_STATE_EVENT_TYPE,
    slug: input.slug,
    gameKind: input.gameKind,
    audience: input.audience,
    ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.round !== undefined ? { round: input.round } : {}),
    ...(input.day !== undefined ? { day: input.day } : {}),
    ...(input.phase ? { phase: input.phase } : {}),
    ...(input.activeCutId ? { activeCutId: input.activeCutId } : {}),
    ...(input.cutsCount !== undefined ? { cutsCount: input.cutsCount } : {}),
    ...(input.cutsOpen !== undefined ? { cutsOpen: input.cutsOpen } : {}),
    canonicalUrl: input.canonicalUrl,
  };
}

export function parseEmbedConfigMessage(data: unknown): EmbedConfigMessage | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== EMBED_CONFIG_EVENT_TYPE) return null;
  const result: EmbedConfigMessage = { type: EMBED_CONFIG_EVENT_TYPE };
  let hasField = false;
  if ("theme" in record && record.theme !== undefined) {
    if (record.theme !== "light" && record.theme !== "dark") return null;
    result.theme = record.theme;
    hasField = true;
  }
  if ("muted" in record && record.muted !== undefined) {
    if (typeof record.muted !== "boolean") return null;
    result.muted = record.muted;
    hasField = true;
  }
  if ("cutsOpen" in record && record.cutsOpen !== undefined) {
    if (typeof record.cutsOpen !== "boolean" && record.cutsOpen !== "toggle") return null;
    result.cutsOpen = record.cutsOpen;
    hasField = true;
  }
  if ("jump" in record && record.jump !== undefined) {
    if (!record.jump || typeof record.jump !== "object" || Array.isArray(record.jump)) return null;
    const rawJump = record.jump as Record<string, unknown>;
    const jump: EmbedJumpConfig = {};
    let hasJumpField = false;
    if ("cutId" in rawJump && rawJump.cutId !== undefined) {
      if (typeof rawJump.cutId !== "string" || !VALID_CUT_ID_RE.test(rawJump.cutId)) return null;
      jump.cutId = rawJump.cutId;
      hasJumpField = true;
    }
    if ("sequence" in rawJump && rawJump.sequence !== undefined) {
      if (typeof rawJump.sequence !== "number" || !Number.isInteger(rawJump.sequence) || rawJump.sequence < 0) return null;
      jump.sequence = rawJump.sequence;
      hasJumpField = true;
    }
    if ("cursor" in rawJump && rawJump.cursor !== undefined) {
      if (typeof rawJump.cursor !== "number" || !Number.isInteger(rawJump.cursor) || rawJump.cursor < 0) return null;
      jump.cursor = rawJump.cursor;
      hasJumpField = true;
    }
    if ("step" in rawJump && rawJump.step !== undefined) {
      if (typeof rawJump.step !== "number" || !Number.isInteger(rawJump.step) || rawJump.step < 0) return null;
      jump.step = rawJump.step;
      hasJumpField = true;
    }
    if ("cue" in rawJump && rawJump.cue !== undefined) {
      if (typeof rawJump.cue !== "string" || rawJump.cue.length === 0 || rawJump.cue.length > 256) return null;
      jump.cue = rawJump.cue;
      hasJumpField = true;
    }
    if (!hasJumpField) return null;
    result.jump = jump;
    hasField = true;
  }
  return hasField ? result : null;
}

export function parseFeaturedSlugsParam(value: string | string[] | undefined, maxCount = 8): string[] {
  const raw = Array.isArray(value) ? value.join(",") : value;
  if (!raw) return [];
  const slugs: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const slug = part.trim();
    if (!slug || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    slugs.push(slug);
    if (slugs.length >= maxCount) break;
  }
  return slugs;
}
