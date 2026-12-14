import type { AudioWatchCoordinate } from "./audio-watch";
import type { ProductionAudience } from "./production-moments/index";
import { stockVoiceById, type StockVoiceId, type VoiceAssignment } from "./voice-catalog";

/** Provider delivery markup only. Never use this parser to infer game facts.
 * Vocabulary checked against https://docs.x.ai/developers/model-capabilities/audio/text-to-speech
 * on 2026-10-24. Bump the version when normalization or the vocabulary changes.
 */
export const AUDIO_DELIVERY_VERSION = 3;
export const AUDIO_WRAPPING_TAGS = [
  "soft", "whisper", "loud", "build-intensity", "decrease-intensity",
  "higher-pitch", "lower-pitch", "slow", "fast", "sing-song", "singing", "emphasis",
] as const;
export const AUDIO_INLINE_TAGS = [
  "pause", "long-pause", "hum-tune", "laugh", "chuckle", "giggle", "cry",
  "tsk", "tongue-click", "lip-smack", "breath", "inhale", "exhale", "sigh",
] as const;
export type AudioWrappingTag = typeof AUDIO_WRAPPING_TAGS[number];
export type AudioInlineTag = typeof AUDIO_INLINE_TAGS[number];
export type AudioDeliveryContext = "speech" | "night-speech" | "thinking" | "night-thinking";

/** Explicit schema-owned field paths; * visits array items only, never arbitrary object keys. */
export interface AudioDeliveryPolicy { fields: readonly string[]; nighttime: boolean }
export interface AcceptedAudioDelivery {
  /** Stored v1/v2 evidence remains readable; new normalization emits v3. */
  version: 1 | 2 | typeof AUDIO_DELIVERY_VERSION;
  fields: Array<{ path: string[]; delivery: CompiledAudioDelivery }>;
}

/** Clean only declared presentation fields. IDs, targets and other decision
 * fields remain untouched and subject to the original exact schema validation.
 */
export function normalizeAudioPayload(value: unknown, policy: AudioDeliveryPolicy): {
  value: unknown; audioDelivery: AcceptedAudioDelivery;
} {
  const result: AcceptedAudioDelivery = { version: AUDIO_DELIVERY_VERSION, fields: [] };
  const visit = (node: unknown, segments: readonly string[], path: string[]): unknown => {
    const [segment, ...remaining] = segments;
    if (segment === undefined) {
      if (typeof node !== "string") return node;
      const thinking = path.at(-1) === "thinking";
      const context = thinking ? policy.nighttime ? "night-thinking" : "thinking"
        : policy.nighttime ? "night-speech" : "speech";
      const delivery = compileAudioDelivery(node, context);
      result.fields.push({ path, delivery });
      return delivery.cleanText;
    }
    if (segment === "*") return Array.isArray(node)
      ? node.map((item, index) => visit(item, remaining, [...path, String(index)])) : node;
    if (!node || typeof node !== "object" || Array.isArray(node) || !Object.hasOwn(node, segment)) return node;
    const record = node as Record<string, unknown>;
    return { ...record, [segment]: visit(record[segment], remaining, [...path, segment]) };
  };
  let clean = value;
  for (const field of policy.fields) clean = visit(clean, field.split("."), []);
  return { value: clean, audioDelivery: result };
}

/** All offsets are UTF-16 code units, matching JS strings and existing alignment contracts. */
export interface AudioTextSpan {
  sourceStart: number;
  sourceEnd: number;
  textStart: number;
  textEnd: number;
}
export type AudioDeliveryAnnotation =
  | { kind: "wrap"; tag: AudioWrappingTag; textStart: number; textEnd: number }
  | { kind: "inline"; tag: AudioInlineTag; textStart: number };
export interface AudioDeliveryDiagnostic {
  code: "unsupported-control" | "malformed-control" | "unmatched-control" | "crossed-control" | "empty-wrapper" | "duplicate-wrapper";
  sourceStart: number;
  sourceEnd: number;
}
/** Private production document: persist in a bucket, not an inline database body.
 * Only cleanText belongs in presentation or subsequent contestant context.
 */
export interface AudioDeliveryDocument {
  version: 1 | 2 | typeof AUDIO_DELIVERY_VERSION;
  sourceText: string;
  cleanText: string;
  sourceMap: AudioTextSpan[];
  annotations: AudioDeliveryAnnotation[];
  diagnostics: AudioDeliveryDiagnostic[];
  taggedText: string;
}

const wrapping = new Set<string>(AUDIO_WRAPPING_TAGS);
const inline = new Set<string>(AUDIO_INLINE_TAGS);
type Token = {
  kind: "open" | "close" | "inline";
  tag: AudioWrappingTag | AudioInlineTag;
  sourceStart: number;
  sourceEnd: number;
  textStart: number;
  nonWhitespaceLength: number;
  pair?: number;
  keep: boolean;
};
type Piece = { text: string } | { token: number };

/** Tolerant, iterative normalization. Broken delivery controls are diagnostics,
 * never structured-decision failures. XML tags are removed; unknown square-bracketed prose stays literal.
 * No trimming, whitespace collapsing, punctuation rewriting or HTML decoding.
 */
export function normalizeAudioDelivery(sourceText: string): AudioDeliveryDocument {
  const diagnostics: AudioDeliveryDiagnostic[] = [];
  const sourceMap: AudioTextSpan[] = [];
  const tokens: Token[] = [];
  const pieces: Piece[] = [];
  const text: string[] = [];
  let textLength = 0;
  let nonWhitespaceLength = 0;
  let cursor = 0;
  const append = (start: number, end: number) => {
    if (start === end) return;
    const value = sourceText.slice(start, end);
    text.push(value);
    pieces.push({ text: value });
    sourceMap.push({ sourceStart: start, sourceEnd: end, textStart: textLength, textEnd: textLength + value.length });
    textLength += value.length;
    nonWhitespaceLength += value.replace(/\s/gu, "").length;
  };
  const diagnose = (token: Pick<Token, "sourceStart" | "sourceEnd">, code: AudioDeliveryDiagnostic["code"]) => {
    diagnostics.push({ code, sourceStart: token.sourceStart, sourceEnd: token.sourceEnd });
  };
  // Strip XML-style tags, including namespaced names and quoted attributes.
  // Unknown square brackets stay literal. Never eat words after an unfinished tag.
  const candidates = /<\/?([a-zA-Z_][\w:.-]*)(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>|\[\/?([a-zA-Z][a-zA-Z-]*)(?:\s+[^\[\]]*)?\]|<\/?([a-zA-Z][a-zA-Z-]*)$|\[\/?([a-zA-Z][a-zA-Z-]*)$/gu;
  for (const match of sourceText.matchAll(candidates)) {
    const raw = match[0];
    const name = (match[1] ?? match[2] ?? match[3] ?? match[4])!;
    const tag = name.toLowerCase();
    const isWrapper = wrapping.has(tag);
    const isInline = inline.has(tag);
    if (!isWrapper && !isInline) {
      if (!raw.startsWith("<") || !raw.endsWith(">")) continue;
      append(cursor, match.index);
      cursor = match.index + raw.length;
      diagnostics.push({ code: "unsupported-control", sourceStart: match.index, sourceEnd: cursor });
      continue;
    }
    append(cursor, match.index);
    cursor = match.index + raw.length;
    const closing = raw.startsWith("</");
    const expected = isInline ? `[${tag}]` : `<${closing ? "/" : ""}${tag}>`;
    const token: Token = {
      kind: isInline ? "inline" : closing ? "close" : "open",
      tag: tag as AudioWrappingTag | AudioInlineTag,
      sourceStart: match.index, sourceEnd: cursor, textStart: textLength, nonWhitespaceLength,
      keep: raw === expected,
    };
    if (!token.keep) diagnose(token, "malformed-control");
    pieces.push({ token: tokens.length });
    tokens.push(token);
  }
  append(cursor, sourceText.length);
  const cleanText = text.join("");

  const stack: number[] = [];
  const byTag = new Map<string, number[]>();
  const pop = () => {
    const index = stack.pop()!;
    byTag.get(tokens[index]!.tag)!.pop();
    return index;
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token.keep || token.kind === "inline") continue;
    if (token.kind === "open") {
      stack.push(index);
      const indices = byTag.get(token.tag) ?? [];
      indices.push(index);
      byTag.set(token.tag, indices);
      continue;
    }
    const opening = byTag.get(token.tag)?.at(-1);
    if (opening === undefined) {
      token.keep = false;
      diagnose(token, "unmatched-control");
      continue;
    }
    while (stack.at(-1) !== opening) {
      const crossed = tokens[pop()]!;
      crossed.keep = false;
      diagnose(crossed, "crossed-control");
    }
    pop();
    const start = tokens[opening]!;
    start.pair = index;
    token.pair = opening;
    if (start.nonWhitespaceLength === token.nonWhitespaceLength) {
      start.keep = token.keep = false;
      diagnose(start, "empty-wrapper");
    }
  }
  for (const index of stack) {
    tokens[index]!.keep = false;
    diagnose(tokens[index]!, "unmatched-control");
  }

  const active = new Set<string>();
  const annotations: AudioDeliveryAnnotation[] = [];
  for (const token of tokens) {
    if (!token.keep) continue;
    if (token.kind === "inline") {
      annotations.push({ kind: "inline", tag: token.tag as AudioInlineTag, textStart: token.textStart });
    } else if (token.kind === "open") {
      const end = tokens[token.pair!]!;
      if (active.has(token.tag)) {
        token.keep = end.keep = false;
        diagnose(token, "duplicate-wrapper");
      } else {
        active.add(token.tag);
        annotations.push({ kind: "wrap", tag: token.tag as AudioWrappingTag, textStart: token.textStart, textEnd: end.textStart });
      }
    } else {
      active.delete(token.tag);
    }
  }
  const taggedText = pieces.map(piece => {
    if ("text" in piece) return piece.text;
    const token = tokens[piece.token]!;
    if (!token.keep) return "";
    return token.kind === "inline" ? `[${token.tag}]` : `<${token.kind === "close" ? "/" : ""}${token.tag}>`;
  }).join("");
  return { version: AUDIO_DELIVERY_VERSION, sourceText, cleanText, sourceMap, annotations, diagnostics, taggedText };
}

export interface CompiledAudioDelivery extends AudioDeliveryDocument {
  context: AudioDeliveryContext;
  /** Original annotations remain distinct from the compiler-added outer envelope. */
  fallbackTag: "higher-pitch" | "lower-pitch" | "soft" | null;
  synthesisText: string;
}

export const VOICE_DIRECTION_MAX_STYLE_CHARS = 280;
export const VOICE_DIRECTION_MAX_VOCAL_CUES_CHARS = 20_000;

export interface AudioClipDirection {
  style?: string;
  vocalCuesText?: string;
  voiceId?: StockVoiceId;
}

export interface NormalizedAudioClipDirection {
  style?: string;
  vocalCuesText?: string;
  voiceId?: StockVoiceId;
}

export interface VoiceDirectionPreset {
  readonly id: string;
  readonly label: string;
  readonly style: string;
}

export const VOICE_DIRECTION_PRESETS: readonly VoiceDirectionPreset[] = Object.freeze([
  Object.freeze({
    id: "whispered-paranoid",
    label: "Whispered / Paranoid",
    style: "whispered, guarded, paranoid, tense undertone",
  }),
  Object.freeze({
    id: "heated-confrontational",
    label: "Heated / Confrontational",
    style: "heated, sharp, confrontational, rising intensity",
  }),
  Object.freeze({
    id: "dry-deadpan",
    label: "Dry / Deadpan",
    style: "dry, flat, deadpan, understated irony",
  }),
  Object.freeze({
    id: "urgent-rushed",
    label: "Urgent / Rushed",
    style: "urgent, rushed, breathless, high stakes",
  }),
  Object.freeze({
    id: "reflective-diary",
    label: "Reflective / Diary",
    style: "quiet, reflective, intimate diary confessional",
  }),
  Object.freeze({
    id: "triumphant",
    label: "Triumphant",
    style: "confident, triumphant, energized, bold finish",
  }),
] as const);

export interface VocalCueTokenDefinition {
  readonly id: string;
  readonly label: string;
  readonly kind: "inline" | "wrap";
  /** Token inserted in Studio vocal-cues editors (Gemini inline tag or shared wrap tag). */
  readonly token: string;
  /** Canonical xAI inline tag (`[tag]`) or wrapping tag (`<tag>...</tag>`). */
  readonly xaiTag: AudioInlineTag | AudioWrappingTag;
  /** Gemini inline vocal burst token, or null when the tag folds into Gemini style. */
  readonly geminiToken: string | null;
}

export const VOCAL_CUE_TOKENS: readonly VocalCueTokenDefinition[] = Object.freeze([
  Object.freeze({ id: "short-pause", label: "Short pause", kind: "inline", token: "<short pause>", xaiTag: "pause", geminiToken: "<short pause>" }),
  Object.freeze({ id: "long-pause", label: "Long pause", kind: "inline", token: "<long pause>", xaiTag: "long-pause", geminiToken: "<long pause>" }),
  Object.freeze({ id: "sigh", label: "Sigh", kind: "inline", token: "<sigh>", xaiTag: "sigh", geminiToken: "<sigh>" }),
  Object.freeze({ id: "laugh", label: "Laugh", kind: "inline", token: "<laugh>", xaiTag: "laugh", geminiToken: "<laugh>" }),
  Object.freeze({ id: "chuckle", label: "Chuckle", kind: "inline", token: "<chuckle>", xaiTag: "chuckle", geminiToken: "<chuckle>" }),
  Object.freeze({ id: "giggle", label: "Giggle", kind: "inline", token: "<giggle>", xaiTag: "giggle", geminiToken: "<giggle>" }),
  Object.freeze({ id: "breath", label: "Breath", kind: "inline", token: "<breath>", xaiTag: "breath", geminiToken: "<breath>" }),
  Object.freeze({ id: "exhales", label: "Exhale", kind: "inline", token: "<exhales>", xaiTag: "exhale", geminiToken: "<exhales>" }),
  Object.freeze({ id: "cry", label: "Cry", kind: "inline", token: "<cry>", xaiTag: "cry", geminiToken: "<cry>" }),
  Object.freeze({ id: "tsk", label: "Tsk", kind: "inline", token: "<tsk>", xaiTag: "tsk", geminiToken: "<tsk>" }),
  Object.freeze({ id: "whisper", label: "Whisper", kind: "wrap", token: "<whisper>", xaiTag: "whisper", geminiToken: null }),
] as const);

const GEMINI_TOKEN_TO_XAI_INLINE: Readonly<Record<string, AudioInlineTag>> = {
  "<short pause>": "pause",
  "<long pause>": "long-pause",
  "<sigh>": "sigh",
  "<laugh>": "laugh",
  "<chuckle>": "chuckle",
  "<giggle>": "giggle",
  "<cry>": "cry",
  "<breath>": "breath",
  "<exhales>": "exhale",
  "<tsk>": "tsk",
};

const GEMINI_INLINE_TOKEN_PATTERN =
  /<(?:short pause|long pause|sigh|laugh|chuckle|giggle|cry|breath|exhales|tsk)>/gu;
const STYLE_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const VOCAL_CUES_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const DIRECTION_ALLOWED_KEYS = ["style", "vocalCuesText", "voiceId"] as const;

function canonicalizeVocalCuesToXai(vocalCuesText: string): string {
  return vocalCuesText.replace(GEMINI_INLINE_TOKEN_PATTERN, (token) => {
    const mapped = GEMINI_TOKEN_TO_XAI_INLINE[token];
    return mapped ? `[${mapped}]` : token;
  });
}

function normalizeSpokenWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

/**
 * Validate and normalize an untrusted `AudioClipDirection` payload without requiring
 * the accepted dialogue text (suitable for HTTP request decoders).
 * Returns `undefined` when all fields are omitted or empty/whitespace.
 */
export function decodeAudioClipDirection(raw: unknown): NormalizedAudioClipDirection | undefined {
  if (raw === undefined) return undefined;
  if (
    !raw
    || typeof raw !== "object"
    || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))
  ) {
    throw new Error("Audio clip direction must be a plain object");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(DIRECTION_ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new Error(`Invalid audio clip direction field ${key}`);
    }
  }

  let style: string | undefined;
  if (record.style !== undefined) {
    if (typeof record.style !== "string") {
      throw new Error("Audio clip direction style must be a string");
    }
    if (STYLE_CONTROL_CHAR_PATTERN.test(record.style)) {
      throw new Error("Audio clip direction style cannot contain control characters");
    }
    const trimmed = record.style.trim();
    if (trimmed.length > VOICE_DIRECTION_MAX_STYLE_CHARS) {
      throw new Error(`Audio clip direction style exceeds ${VOICE_DIRECTION_MAX_STYLE_CHARS} characters`);
    }
    if (trimmed.length > 0) style = trimmed;
  }

  let vocalCuesText: string | undefined;
  if (record.vocalCuesText !== undefined) {
    if (typeof record.vocalCuesText !== "string") {
      throw new Error("Audio clip direction vocalCuesText must be a string");
    }
    if (VOCAL_CUES_CONTROL_CHAR_PATTERN.test(record.vocalCuesText)) {
      throw new Error("Audio clip direction vocalCuesText cannot contain control characters");
    }
    const trimmed = record.vocalCuesText.trim();
    if (trimmed.length > VOICE_DIRECTION_MAX_VOCAL_CUES_CHARS) {
      throw new Error(`Audio clip direction vocalCuesText exceeds ${VOICE_DIRECTION_MAX_VOCAL_CUES_CHARS} characters`);
    }
    if (trimmed.length > 0) {
      const normalized = normalizeAudioDelivery(canonicalizeVocalCuesToXai(trimmed));
      if (normalized.diagnostics.length > 0) {
        const codes = Array.from(new Set(normalized.diagnostics.map(d => d.code))).join(", ");
        throw new Error(`Audio clip direction vocalCuesText contains unsupported or malformed delivery tags (${codes})`);
      }
      vocalCuesText = trimmed;
    }
  }

  let voiceId: StockVoiceId | undefined;
  if (record.voiceId !== undefined) {
    if (typeof record.voiceId !== "string") {
      throw new Error("Audio clip direction voiceId must be a stock voice ID");
    }
    const trimmed = record.voiceId.trim();
    if (trimmed.length > 0) {
      const voice = stockVoiceById(trimmed);
      if (!voice) {
        throw new Error(`Unknown stock voice ID: ${trimmed}`);
      }
      voiceId = voice.id;
    }
  }

  if (style === undefined && vocalCuesText === undefined && voiceId === undefined) {
    return undefined;
  }
  return {
    ...(style !== undefined ? { style } : {}),
    ...(vocalCuesText !== undefined ? { vocalCuesText } : {}),
    ...(voiceId !== undefined ? { voiceId } : {}),
  };
}

/**
 * Validate `AudioClipDirection` against the immutable accepted canonical dialogue text.
 * Rejects control characters, style > 280 chars, unknown stock voices, unsupported/malformed tags,
 * and any added, deleted, or modified spoken words in `vocalCuesText`.
 * Returns `undefined` when all direction fields are omitted or empty/whitespace so default recipes stay byte-identical.
 */
export function validateAudioClipDirection(
  direction: AudioClipDirection | undefined,
  acceptedText: string,
): NormalizedAudioClipDirection | undefined {
  const decoded = decodeAudioClipDirection(direction);
  if (!decoded) return undefined;
  if (decoded.vocalCuesText !== undefined) {
    const candidateClean = normalizeAudioDelivery(canonicalizeVocalCuesToXai(decoded.vocalCuesText)).cleanText;
    const expectedClean = normalizeAudioDelivery(acceptedText).cleanText;
    if (normalizeSpokenWhitespace(candidateClean) !== normalizeSpokenWhitespace(expectedClean)) {
      throw new Error(
        "Audio clip direction vocalCuesText must preserve the exact accepted words without adding, removing, or editing dialogue",
      );
    }
  }
  return decoded;
}

/**
 * Context comes from canonical phase/moment metadata, never from prose.
 * Same-axis inner wrappers are stripped deterministically before applying the
 * context's outer envelope so models can use one static modifier palette across
 * all phases without awkward or conflicting nested delivery tags:
 * - `speech`: strip nothing, no forced outer wrap.
 * - `thinking`: strip inner pitch wraps (`higher-pitch`, `lower-pitch`), outer-wrap in `<higher-pitch>`.
 * - `night-thinking`: strip inner pitch wraps (`higher-pitch`, `lower-pitch`), outer-wrap in `<lower-pitch>`.
 * - `night-speech`: strip inner volume wraps (`soft`, `loud`), outer-wrap in `<soft>` unless already wrapped in `<whisper>`.
 */
export function compileAudioDelivery(
  sourceText: string,
  context: AudioDeliveryContext,
  direction?: AudioClipDirection,
): CompiledAudioDelivery {
  const normalizedDirection = validateAudioClipDirection(direction, sourceText);
  const effectiveSource = normalizedDirection?.vocalCuesText
    ? canonicalizeVocalCuesToXai(normalizedDirection.vocalCuesText)
    : sourceText;
  const document = normalizeAudioDelivery(effectiveSource);
  const strippedBody =
    context === "thinking" || context === "night-thinking"
      ? document.taggedText.replace(/<\/?(?:higher-pitch|lower-pitch)>/gu, "")
      : context === "night-speech"
        ? document.taggedText.replace(/<\/?(?:soft|loud)>/gu, "")
        : document.taggedText;
  const hasSpokenContent = Boolean(document.cleanText.trim());
  const alreadyWhispered =
    context === "night-speech"
    && hasSpokenContent
    && document.annotations.some(
      annotation =>
        annotation.kind === "wrap"
        && annotation.tag === "whisper"
        && !document.cleanText.slice(0, annotation.textStart).trim()
        && !document.cleanText.slice(annotation.textEnd).trim(),
    );
  const fallbackTag: CompiledAudioDelivery["fallbackTag"] = !hasSpokenContent
    ? null
    : context === "thinking"
      ? "higher-pitch"
      : context === "night-thinking"
        ? "lower-pitch"
        : context === "night-speech" && !alreadyWhispered
          ? "soft"
          : null;
  return {
    ...document,
    context,
    fallbackTag,
    synthesisText: fallbackTag ? `<${fallbackTag}>${strippedBody}</${fallbackTag}>` : strippedBody,
  };
}

export interface CompiledGeminiAudioDelivery extends AudioDeliveryDocument {
  context: AudioDeliveryContext;
  /** Turn-level natural-language direction for Gemini `speech_metadata.style`. */
  style: string | null;
  /** Verbatim transcript with Gemini `<...>` inline vocal bursts; no xAI XML wrappers. */
  text: string;
}

const GEMINI_INLINE_TAG_MAP: Readonly<Partial<Record<AudioInlineTag, string>>> = {
  pause: "<short pause>",
  "long-pause": "<long pause>",
  laugh: "<laugh>",
  chuckle: "<chuckle>",
  giggle: "<giggle>",
  cry: "<cry>",
  sigh: "<sigh>",
  breath: "<breath>",
  inhale: "<breath>",
  exhale: "<exhales>",
  tsk: "<tsk>",
};

const GEMINI_WRAP_STYLE_MAP: Readonly<Partial<Record<AudioWrappingTag, string>>> = {
  whisper: "whispering",
  soft: "softly",
  loud: "loud and forceful",
  "build-intensity": "building intensity",
  "decrease-intensity": "winding down calmly",
  slow: "speaking slowly",
  fast: "speaking quickly",
  "sing-song": "playful sing-song cadence",
  singing: "melodic singing cadence",
  emphasis: "with firm emphasis",
};

/**
 * Compile normalized delivery annotations into Gemini 3.8 TTS inputs:
 * - Context + wrapping tags + optional producer `direction.style` become concise turn-level `speech_metadata.style`.
 * - Supported inline cues (from source or validated `direction.vocalCuesText`) map to Gemini's documented `<...>` vocal burst tags.
 * - All xAI XML wrappers are omitted so Gemini never speaks or misreads them.
 * - Omitting `direction` (or passing empty/whitespace fields) produces byte-identical legacy output.
 */
export function compileGeminiAudioDelivery(
  sourceText: string,
  context: AudioDeliveryContext,
  direction?: AudioClipDirection,
): CompiledGeminiAudioDelivery {
  const normalizedDirection = validateAudioClipDirection(direction, sourceText);
  const effectiveSource = normalizedDirection?.vocalCuesText
    ? canonicalizeVocalCuesToXai(normalizedDirection.vocalCuesText)
    : sourceText;
  const document = normalizeAudioDelivery(effectiveSource);
  const hasSpokenContent = Boolean(document.cleanText.trim());
  const inlines = document.annotations
    .filter((annotation): annotation is Extract<AudioDeliveryAnnotation, { kind: "inline" }> => annotation.kind === "inline")
    .map((annotation) => ({
      textStart: annotation.textStart,
      replacement: GEMINI_INLINE_TAG_MAP[annotation.tag] ?? null,
    }))
    .filter((entry): entry is { textStart: number; replacement: string } => entry.replacement !== null);

  let cursor = 0;
  const parts: string[] = [];
  for (const entry of inlines) {
    if (entry.textStart > cursor) {
      parts.push(document.cleanText.slice(cursor, entry.textStart));
      cursor = entry.textStart;
    }
    const prev = parts.at(-1);
    const needsLeadingSpace = Boolean(prev && !/\s$/u.test(prev));
    const nextChar = document.cleanText.slice(cursor, cursor + 1);
    const needsTrailingSpace = Boolean(nextChar && !/^\s/u.test(nextChar));
    parts.push(`${needsLeadingSpace ? " " : ""}${entry.replacement}${needsTrailingSpace ? " " : ""}`);
  }
  if (cursor < document.cleanText.length) {
    parts.push(document.cleanText.slice(cursor));
  }
  const text = parts.join("");

  const styles: string[] = [];
  const addStyle = (value: string | undefined) => {
    if (value && !styles.includes(value)) styles.push(value);
  };

  if (hasSpokenContent) {
    const wraps = document.annotations.filter(
      (annotation): annotation is Extract<AudioDeliveryAnnotation, { kind: "wrap" }> =>
        annotation.kind === "wrap",
    );
    const fullWhisper = wraps.some(
      (annotation) =>
        annotation.tag === "whisper"
        && !document.cleanText.slice(0, annotation.textStart).trim()
        && !document.cleanText.slice(annotation.textEnd).trim(),
    );

    if (context === "thinking") {
      addStyle("quiet internal monologue, slightly higher pitch");
    } else if (context === "night-thinking") {
      addStyle("hushed nighttime internal monologue, lower pitch, tense");
    } else if (context === "night-speech") {
      addStyle(fullWhisper ? "whispering urgently" : "soft, hushed, low volume");
    }

    for (const wrap of wraps) {
      if (context === "thinking" || context === "night-thinking") {
        if (wrap.tag === "higher-pitch" || wrap.tag === "lower-pitch") continue;
      }
      if (context === "night-speech" && (wrap.tag === "soft" || (fullWhisper && wrap.tag === "whisper"))) {
        continue;
      }
      addStyle(GEMINI_WRAP_STYLE_MAP[wrap.tag]);
      if (styles.length >= 3) break;
    }

    if (normalizedDirection?.style) {
      const directedStyle = normalizedDirection.style;
      const lowerDirected = directedStyle.toLowerCase();
      const dedupedBase = styles.filter(entry => entry.toLowerCase() !== lowerDirected);
      styles.length = 0;
      styles.push(directedStyle, ...dedupedBase);
    }
  }

  return {
    ...document,
    context,
    style: styles.length ? styles.join("; ") : null,
    text,
  };
}

export interface GeminiInteractionsSpeechPart {
  type: "text";
  text: string;
  annotations?: Array<{ type: "speech_metadata"; style: string }>;
}

export interface GeminiBatchSpeechPart {
  text: string;
  speechMetadata?: { style: string };
}

/** Build the Gemini Interactions API text/speech_metadata content part. */
export function buildGeminiInteractionsSpeechPart(
  compiled: Pick<CompiledGeminiAudioDelivery, "text" | "style">,
): GeminiInteractionsSpeechPart {
  return {
    type: "text",
    text: compiled.text,
    ...(compiled.style ? { annotations: [{ type: "speech_metadata", style: compiled.style }] } : {}),
  };
}

/** Build the Gemini Batch API text/speechMetadata content part. */
export function buildGeminiBatchSpeechPart(
  compiled: Pick<CompiledGeminiAudioDelivery, "text" | "style">,
): GeminiBatchSpeechPart {
  return {
    text: compiled.text,
    ...(compiled.style ? { speechMetadata: { style: compiled.style } } : {}),
  };
}

export interface AudioSourceLineContract {
  momentId: string;
  productionMomentId?: string;
  watch?: Partial<Record<ProductionAudience, AudioWatchCoordinate>>;
  speakerId: string | null;
  text: string;
  formalSpeechText?: string;
  synthesisText: string;
  context: AudioDeliveryContext;
  eventSequence: number;
  annotationSequence?: number;
  audiences: ProductionAudience[];
}

export interface AudioClipRecipe extends AudioSourceLineContract {
  version: 1;
  voice: VoiceAssignment;
  codec: "mp3";
  sampleRate: 44100;
  bitRate: 192000;
  direction?: NormalizedAudioClipDirection;
}

/**
 * Build a deterministic `AudioClipRecipe` with optional producer `direction`.
 * When `direction` is omitted or normalizes to empty, no `direction` property is added,
 * keeping recipe JSON and `recipeHash` 100% byte-identical to legacy historical recipes.
 */
export function buildAudioClipRecipe<TLine extends AudioSourceLineContract>(
  line: TLine,
  voice: VoiceAssignment,
  direction?: AudioClipDirection,
): TLine & AudioClipRecipe {
  const acceptedText = line.formalSpeechText ?? line.text;
  const normalizedDirection = validateAudioClipDirection(direction, acceptedText);
  const base: TLine & AudioClipRecipe = {
    ...line,
    version: 1,
    voice,
    codec: "mp3",
    sampleRate: 44100,
    bitRate: 192000,
  };
  if (!normalizedDirection) {
    if ("direction" in base) {
      delete base.direction;
    }
    return base;
  }
  const synthesisText = normalizedDirection.vocalCuesText
    ? compileAudioDelivery(acceptedText, line.context, normalizedDirection).synthesisText
    : line.synthesisText;
  return {
    ...base,
    synthesisText,
    direction: normalizedDirection,
  };
}

/**
 * Phase-invariant delivery tag palette for both audio and non-audio games so
 * `m0:system` stays identical across day, night, and non-speech turns while
 * `compileAudioDelivery` enforces context-appropriate pitch/volume envelopes.
 */
export function audioDeliveryGuidance(_nighttime?: boolean): string {
  return [
    "Delivery tags are optional production notes inside spoken text and thinking, never game actions.",
    `You may mix these wrapping tags around phrases: ${AUDIO_WRAPPING_TAGS.map(tag => `<${tag}>...</${tag}>`).join(", ")}.`,
    `You may insert these expression tags: ${AUDIO_INLINE_TAGS.map(tag => `[${tag}]`).join(", ")}.`,
    "Use tags sparingly and only in requested speech/thinking fields. Never add a thinking field when it is absent from the schema. Preserve the exact requested JSON shape. Do not put tags in IDs, targets, votes or other machine-interpreted fields.",
    "Use only the listed delivery tags; do not invent XML tags such as <warm> or bracketed emotion labels.",
  ].join("\n");
}
