import {
  assertCommunicationPhaseMatchesPolicy,
  type CommunicationPhase,
} from "@influence/engine/competitions/communication";
import { competitionRoster, type BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import { CompetitionRuntimeError } from "@influence/engine/competitions/protocol";
import { resultFromRanking, type HouseCommission } from "@influence/engine/competitions/result";
import type { SceneRecipe } from "@influence/engine/competitions/scene";
import { canonicalDigest, validateValue } from "@influence/engine/competitions/schemas";
import { runCompetitionOperation } from "../sandbox";
import { parseFixtureObject } from "../qualification/fixtures";

export type FuzzStrategy = "random" | "all_pass" | "min_boundary" | "max_boundary";

export interface FuzzCapturedState {
  label: string;
  kind: SceneRecipe["kind"];
  observation: unknown;
  events: unknown[];
  orderedPlayerIds?: string[];
}

export interface FuzzGameSummary {
  seed: string;
  strategy: FuzzStrategy;
  steps: number;
  terminated: boolean;
  orderedPlayerIds?: string[];
  failure?: string;
}

export interface FuzzRolloutSummary {
  gamesAttempted: number;
  gamesCompleted: number;
  totalSteps: number;
  replayChecks: number;
  privacyChecks: number;
  schemaChecks: number;
  failures: string[];
  games: FuzzGameSummary[];
  capturedStates: FuzzCapturedState[];
}

export class FuzzRolloutFailure extends Error {
  override name = "FuzzRolloutFailure";
  constructor(public readonly report: FuzzRolloutSummary) {
    super(
      `Adversarial fuzz rollout failed (${report.failures.length} issue${report.failures.length === 1 ? "" : "s"}):\n`
      + report.failures.slice(0, 8).map(item => `- ${item}`).join("\n"),
    );
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

type JsonSchema = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveLocalSchemaRef(root: unknown, reference: string): unknown {
  if (!reference.startsWith("#/")) return null;
  let target: unknown = root;
  for (const part of decodeURIComponent(reference.slice(2)).split("/")) {
    if (/~(?![01])/.test(part)) return null;
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) return null;
    target = (target as Record<string, unknown>)[key];
  }
  return target;
}

function intersectSchemas(leftRaw: JsonSchema, rightRaw: JsonSchema, root: unknown, depth = 0): JsonSchema {
  if (depth > 8) return { ...leftRaw, ...rightRaw };
  const a = derefSchema(leftRaw, root) ?? leftRaw;
  const b = derefSchema(rightRaw, root) ?? rightRaw;
  const merged: JsonSchema = { ...a, ...b };

  if ("const" in a) merged.const = a.const;
  else if ("const" in b) merged.const = b.const;

  if (Array.isArray(a.enum) && Array.isArray(b.enum)) {
    const bDigests = new Set(b.enum.map(canonicalDigest));
    const common = a.enum.filter(item => bDigests.has(canonicalDigest(item)));
    merged.enum = common.length > 0 ? common : a.enum;
  } else if (Array.isArray(a.enum)) {
    merged.enum = a.enum;
  } else if (Array.isArray(b.enum)) {
    merged.enum = b.enum;
  }

  if (a.type === "integer" && b.type === "number") merged.type = "integer";
  else if (b.type === "integer" && a.type === "number") merged.type = "integer";
  else if (a.type !== undefined && b.type === undefined) merged.type = a.type;

  for (const key of ["minimum", "exclusiveMinimum", "minLength", "minItems"] as const) {
    if (typeof a[key] === "number" && typeof b[key] === "number") merged[key] = Math.max(a[key], b[key]);
    else if (typeof a[key] === "number") merged[key] = a[key];
    else if (typeof b[key] === "number") merged[key] = b[key];
  }
  for (const key of ["maximum", "exclusiveMaximum", "maxLength", "maxItems"] as const) {
    if (typeof a[key] === "number" && typeof b[key] === "number") merged[key] = Math.min(a[key], b[key]);
    else if (typeof a[key] === "number") merged[key] = a[key];
    else if (typeof b[key] === "number") merged[key] = b[key];
  }
  if (a.uniqueItems === true || b.uniqueItems === true) merged.uniqueItems = true;
  if (typeof a.pattern === "string" && typeof b.pattern !== "string") merged.pattern = a.pattern;
  if (typeof a.multipleOf === "number" && typeof b.multipleOf !== "number") merged.multipleOf = a.multipleOf;

  if (isRecord(a.items) && isRecord(b.items)) {
    merged.items = intersectSchemas(a.items, b.items, root, depth + 1);
  } else if (isRecord(a.items)) {
    merged.items = a.items;
  }

  if (isRecord(a.properties) || isRecord(b.properties)) {
    const aProps = isRecord(a.properties) ? a.properties : {};
    const bProps = isRecord(b.properties) ? b.properties : {};
    const props: Record<string, unknown> = { ...aProps };
    for (const [key, value] of Object.entries(bProps)) {
      const existing = props[key];
      props[key] = isRecord(existing) && isRecord(value)
        ? intersectSchemas(existing, value, root, depth + 1)
        : value;
    }
    merged.properties = props;
  }

  if (Array.isArray(a.required) || Array.isArray(b.required)) {
    const req = new Set<string>();
    for (const list of [a.required, b.required]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === "string") req.add(item);
      }
    }
    merged.required = [...req];
  }

  return merged;
}

function derefSchema(schema: unknown, root: unknown): JsonSchema | null {
  let current = schema;
  const seen = new Set<string>();
  while (isRecord(current) && typeof current.$ref === "string") {
    if (seen.has(current.$ref)) return null;
    seen.add(current.$ref);
    const target = resolveLocalSchemaRef(root, current.$ref);
    if (!isRecord(target)) return null;
    const { $ref: _ref, $defs: _defs, definitions: _definitions, ...siblings } = current;
    current = Object.keys(siblings).length > 0 ? intersectSchemas(target, siblings, root) : target;
  }
  return isRecord(current) ? current : null;
}

function isPassLikeVariant(schema: JsonSchema, root: unknown): boolean {
  const resolved = derefSchema(schema, root);
  if (!resolved) return false;
  const props = isRecord(resolved.properties) ? resolved.properties : null;
  if (!props) return false;
  for (const rawField of Object.values(props)) {
    const field = derefSchema(rawField, root);
    if (!field) continue;
    const text = typeof field.const === "string"
      ? field.const
      : Array.isArray(field.enum) && typeof field.enum[0] === "string"
        ? field.enum[0]
        : "";
    if (/^(pass|skip|wait|fold|decline|noop|done|end)$/i.test(text)) return true;
  }
  return false;
}

const UNIQUE_STRING_CHARS: readonly string[] = (() => {
  const chars: string[] = [];
  for (let code = 0x21; code <= 0x7e; code++) chars.push(String.fromCharCode(code));
  for (let code = 0x00c0; code <= 0x024f; code++) chars.push(String.fromCodePoint(code));
  return chars;
})();

function encodeBaseString(index: number, length: number): string {
  const base = UNIQUE_STRING_CHARS.length;
  let remaining = index;
  const out = new Array<string>(length);
  for (let pos = length - 1; pos >= 0; pos--) {
    out[pos] = UNIQUE_STRING_CHARS[remaining % base]!;
    remaining = Math.floor(remaining / base);
  }
  return out.join("");
}

function synthesizeDeterministicDistinctCandidate(
  itemSchema: unknown,
  seen: ReadonlySet<string>,
  root: unknown,
): { found: true; value: unknown } | { found: false } {
  let schema = derefSchema(itemSchema, root);
  if (!schema) return { found: false };
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const { allOf, ...enclosing } = schema;
    let merged: JsonSchema = enclosing;
    for (const part of allOf) {
      const resolvedPart = derefSchema(part, root);
      if (resolvedPart) {
        merged = Object.keys(merged).length > 0 ? intersectSchemas(merged, resolvedPart, root) : resolvedPart;
      }
    }
    schema = merged;
  }
  if ("const" in schema) {
    return seen.has(canonicalDigest(schema.const)) ? { found: false } : { found: true, value: schema.const };
  }
  if (Array.isArray(schema.enum)) {
    for (const candidate of schema.enum) {
      if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
    }
    return { found: false };
  }
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "boolean") {
    for (const candidate of [false, true]) {
      if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
    }
    return { found: false };
  }
  if (type === "string") {
    if (schema.pattern === "^sha256:[0-9a-f]{64}$") {
      for (let i = 0; i < seen.size + 16; i++) {
        const candidate = `sha256:${i.toString(16).padStart(64, "0")}`;
        if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
      }
      return { found: false };
    }
    if (typeof schema.pattern === "string") {
      return { found: false };
    }
    const minLen = typeof schema.minLength === "number" ? Math.max(0, schema.minLength) : 0;
    const maxLen = typeof schema.maxLength === "number" ? Math.max(minLen, schema.maxLength) : Math.max(minLen, 16);
    if (minLen === 0 && !seen.has(canonicalDigest(""))) {
      return { found: true, value: "" };
    }
    const startLen = Math.max(1, minLen);
    const endLen = Math.min(maxLen, Math.max(startLen, 16));
    const base = UNIQUE_STRING_CHARS.length;
    for (let len = startLen; len <= endLen; len++) {
      const capacity = len >= 4 ? Number.MAX_SAFE_INTEGER : base ** len;
      const limit = Math.min(capacity, seen.size + 64);
      for (let i = 0; i < limit; i++) {
        const candidate = encodeBaseString(i, len);
        if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
      }
    }
    return { found: false };
  }
  if (type === "integer") {
    const hasMin = typeof schema.minimum === "number";
    const hasExMin = typeof schema.exclusiveMinimum === "number";
    const hasMax = typeof schema.maximum === "number";
    const hasExMax = typeof schema.exclusiveMaximum === "number";
    const minInt = Math.max(
      hasMin ? Math.ceil(schema.minimum as number) : -Infinity,
      hasExMin ? Math.floor(schema.exclusiveMinimum as number) + 1 : -Infinity,
    );
    const maxInt = Math.min(
      hasMax ? Math.floor(schema.maximum as number) : Infinity,
      hasExMax ? Math.ceil(schema.exclusiveMaximum as number) - 1 : Infinity,
    );
    const hasLower = hasMin || hasExMin;
    const hasUpper = hasMax || hasExMax;
    const multipleOf = typeof schema.multipleOf === "number" && schema.multipleOf > 0 ? schema.multipleOf : undefined;
    let step = 1;
    if (multipleOf !== undefined) {
      if (Number.isInteger(multipleOf)) {
        step = multipleOf;
      } else {
        let resolvedStep: number | null = null;
        for (let mult = 1; mult <= 1000; mult++) {
          const cand = mult * multipleOf;
          if (Math.abs(cand - Math.round(cand)) < 1e-9) {
            resolvedStep = Math.round(cand);
            break;
          }
        }
        if (resolvedStep === null || resolvedStep <= 0) return { found: false };
        step = resolvedStep;
      }
    }
    const low = hasLower ? Math.ceil(minInt / step) * step : (hasUpper ? Math.floor(maxInt / step) * step - step * (seen.size + 16) : 0);
    const high = hasUpper ? Math.floor(maxInt / step) * step : low + step * (seen.size + 16);
    const maxScan = seen.size + 64;
    for (let i = 0; i < maxScan; i++) {
      const candidate = low + i * step;
      if (candidate > high) break;
      if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
    }
    return { found: false };
  }
  return { found: false };
}

/** Synthesizes deterministic schema-valid values for adversarial fuzz testing. */
export function synthesizeFromSchema(
  rawSchema: unknown,
  strategy: FuzzStrategy,
  rng: () => number,
  depth = 0,
  root: unknown = rawSchema,
): unknown {
  if (depth > 8) return null;
  const schema = derefSchema(rawSchema, root);
  if (!schema) return null;
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const { allOf, ...enclosing } = schema;
    let merged: JsonSchema = enclosing;
    for (const part of allOf) {
      const resolvedPart = derefSchema(part, root);
      if (resolvedPart) {
        merged = Object.keys(merged).length > 0 ? intersectSchemas(merged, resolvedPart, root) : resolvedPart;
      }
    }
    return synthesizeFromSchema(merged, strategy, rng, depth + 1, root);
  }
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (strategy === "all_pass") {
      const passOption = schema.enum.find(
        item => typeof item === "string" && /^(pass|skip|wait|fold|decline|noop|done|end)$/i.test(item),
      );
      if (passOption !== undefined) return passOption;
      return schema.enum[0];
    }
    if (strategy === "min_boundary") return schema.enum[0];
    if (strategy === "max_boundary") return schema.enum[schema.enum.length - 1];
    return schema.enum[Math.floor(rng() * schema.enum.length)];
  }
  const variants = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (variants && variants.length > 0) {
    const { oneOf: _oneOf, anyOf: _anyOf, ...enclosing } = schema;
    const hasEnclosing = Object.keys(enclosing).length > 0;
    const synthesizeVariant = (variant: unknown) => {
      const target = isRecord(variant) && hasEnclosing
        ? intersectSchemas(enclosing, variant, root)
        : variant;
      return synthesizeFromSchema(target, strategy, rng, depth + 1, root);
    };
    const objectVariants = variants.filter(isRecord);
    if (strategy === "all_pass") {
      const passVariant = objectVariants.find(variant => isPassLikeVariant(variant, root));
      if (passVariant) return synthesizeVariant(passVariant);
      return synthesizeVariant(variants[0]);
    }
    if (strategy === "min_boundary") return synthesizeVariant(variants[0]);
    if (strategy === "max_boundary") return synthesizeVariant(variants[variants.length - 1]);
    return synthesizeVariant(variants[Math.floor(rng() * variants.length)]);
  }
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "null") return null;
  if (type === "boolean") {
    if (strategy === "min_boundary" || strategy === "all_pass") return false;
    if (strategy === "max_boundary") return true;
    return rng() >= 0.5;
  }
  if (type === "integer" || type === "number") {
    const hasMin = typeof schema.minimum === "number";
    const hasExMin = typeof schema.exclusiveMinimum === "number";
    const hasMax = typeof schema.maximum === "number";
    const hasExMax = typeof schema.exclusiveMaximum === "number";
    const minVal = hasMin ? (schema.minimum as number) : -Infinity;
    const exMinVal = hasExMin ? (schema.exclusiveMinimum as number) : -Infinity;
    const maxVal = hasMax ? (schema.maximum as number) : Infinity;
    const exMaxVal = hasExMax ? (schema.exclusiveMaximum as number) : Infinity;
    const hasLower = hasMin || hasExMin;
    const hasUpper = hasMax || hasExMax;
    const multipleOf = typeof schema.multipleOf === "number" && schema.multipleOf > 0 ? schema.multipleOf : undefined;

    if (type === "integer") {
      const minInt = Math.max(
        hasMin ? Math.ceil(minVal) : -Infinity,
        hasExMin ? Math.floor(exMinVal) + 1 : -Infinity,
      );
      const maxInt = Math.min(
        hasMax ? Math.floor(maxVal) : Infinity,
        hasExMax ? Math.ceil(exMaxVal) - 1 : Infinity,
      );
      if (multipleOf !== undefined) {
        let intStep: number | null = Number.isInteger(multipleOf) ? multipleOf : null;
        if (intStep === null) {
          for (let mult = 1; mult <= 1000; mult++) {
            const candidate = mult * multipleOf;
            if (Math.abs(candidate - Math.round(candidate)) < 1e-9) {
              intStep = Math.round(candidate);
              break;
            }
          }
        }
        if (intStep !== null && intStep > 0) {
          const kMin = hasLower ? Math.ceil(minInt / intStep) : null;
          const kMax = hasUpper ? Math.floor(maxInt / intStep) : null;
          const kStart = kMin !== null ? kMin : (kMax !== null ? kMax - 10 : 0);
          const kEnd = kMax !== null ? kMax : kStart + 10;
          if (kStart <= kEnd) {
            const k = strategy === "min_boundary" || strategy === "all_pass"
              ? kStart
              : strategy === "max_boundary"
                ? kEnd
                : kStart + Math.floor(rng() * (kEnd - kStart + 1));
            return k * intStep;
          }
        }
      }
      const low = hasLower ? minInt : (hasUpper ? maxInt - 10 : 0);
      const high = hasUpper ? maxInt : low + 10;
      const clampedHigh = Math.max(low, high);
      if (strategy === "min_boundary" || strategy === "all_pass") return low;
      if (strategy === "max_boundary") return clampedHigh;
      return low + Math.floor(rng() * (clampedHigh - low + 1));
    }

    let lowerBound: number;
    let lowerStrict: boolean;
    if (hasMin && hasExMin) {
      if (exMinVal >= minVal) {
        lowerBound = exMinVal;
        lowerStrict = true;
      } else {
        lowerBound = minVal;
        lowerStrict = false;
      }
    } else if (hasExMin) {
      lowerBound = exMinVal;
      lowerStrict = true;
    } else if (hasMin) {
      lowerBound = minVal;
      lowerStrict = false;
    } else {
      const refUpper = Math.min(maxVal, exMaxVal);
      lowerBound = hasUpper ? refUpper - 10 : 0;
      lowerStrict = false;
    }

    let upperBound: number;
    let upperStrict: boolean;
    if (hasMax && hasExMax) {
      if (exMaxVal <= maxVal) {
        upperBound = exMaxVal;
        upperStrict = true;
      } else {
        upperBound = maxVal;
        upperStrict = false;
      }
    } else if (hasExMax) {
      upperBound = exMaxVal;
      upperStrict = true;
    } else if (hasMax) {
      upperBound = maxVal;
      upperStrict = false;
    } else {
      upperBound = lowerBound + 10;
      upperStrict = false;
    }

    if (multipleOf !== undefined) {
      const kMin = hasLower
        ? (lowerStrict ? Math.floor(lowerBound / multipleOf) + 1 : Math.ceil(lowerBound / multipleOf))
        : null;
      const kMax = hasUpper
        ? (upperStrict ? Math.ceil(upperBound / multipleOf) - 1 : Math.floor(upperBound / multipleOf))
        : null;
      const kStart = kMin !== null ? kMin : (kMax !== null ? kMax - 10 : 0);
      const kEnd = kMax !== null ? kMax : kStart + 10;
      if (kStart <= kEnd) {
        const k = strategy === "min_boundary" || strategy === "all_pass"
          ? kStart
          : strategy === "max_boundary"
            ? kEnd
            : kStart + Math.floor(rng() * (kEnd - kStart + 1));
        return k * multipleOf;
      }
    }

    const width = upperBound - lowerBound;
    if (width <= 0) return lowerBound;
    const margin = Math.min(width / 4, 0.1);
    const safeLow = lowerStrict ? lowerBound + margin : lowerBound;
    const safeHigh = upperStrict ? upperBound - margin : upperBound;
    if (strategy === "min_boundary" || strategy === "all_pass") return safeLow;
    if (strategy === "max_boundary") return safeHigh;
    return safeLow + rng() * (safeHigh - safeLow);
  }
  if (type === "string") {
    if (schema.pattern === "^sha256:[0-9a-f]{64}$") {
      if (strategy === "random") {
        const hex = "0123456789abcdef";
        let digest = "";
        for (let i = 0; i < 64; i++) {
          digest += hex[Math.floor(rng() * hex.length)];
        }
        return `sha256:${digest}`;
      }
      return `sha256:${"0".repeat(64)}`;
    }
    const minLen = typeof schema.minLength === "number" ? Math.max(0, schema.minLength) : 0;
    const maxLen = typeof schema.maxLength === "number" ? Math.max(minLen, schema.maxLength) : Math.max(minLen, 16);
    if (maxLen === 0 || (minLen === 0 && strategy === "min_boundary")) return "";
    if (strategy === "random") {
      const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
      const cappedMax = Math.min(maxLen, Math.max(minLen, 16));
      const targetLen = minLen + Math.floor(rng() * (cappedMax - minLen + 1));
      let value = "";
      for (let i = 0; i < targetLen; i++) {
        value += alphabet[Math.floor(rng() * alphabet.length)];
      }
      return value;
    }
    const targetLen = strategy === "min_boundary" ? minLen : Math.min(maxLen, Math.max(minLen, 4));
    return "a".repeat(targetLen);
  }
  if (type === "array") {
    const minItems = typeof schema.minItems === "number" ? Math.max(0, schema.minItems) : 0;
    const maxItems = typeof schema.maxItems === "number" ? Math.max(minItems, Math.min(schema.maxItems, 6)) : Math.max(minItems, 2);
    const count = strategy === "min_boundary" || strategy === "all_pass"
      ? minItems
      : strategy === "max_boundary"
        ? maxItems
        : minItems + Math.floor(rng() * (maxItems - minItems + 1));
    const unique = schema.uniqueItems === true;
    const items: unknown[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < count; i++) {
      let candidate = synthesizeFromSchema(schema.items, strategy, rng, depth + 1, root);
      if (unique) {
        let tries = 0;
        while (seen.has(canonicalDigest(candidate)) && tries < 32) {
          candidate = synthesizeFromSchema(schema.items, "random", rng, depth + 1, root);
          tries++;
        }
        if (seen.has(canonicalDigest(candidate))) {
          const deterministic = synthesizeDeterministicDistinctCandidate(schema.items, seen, root);
          if (deterministic.found) {
            candidate = deterministic.value;
          }
        }
        const digest = canonicalDigest(candidate);
        if (seen.has(digest)) {
          if (items.length < minItems) {
            throw new Error(`Cannot satisfy uniqueItems array minItems=${minItems}; only synthesized ${items.length} distinct items`);
          }
          break;
        }
        seen.add(digest);
      }
      items.push(candidate);
    }
    return items;
  }
  if (type === "object" || isRecord(schema.properties)) {
    const props = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : []);
    const result: Record<string, unknown> = {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (required.has(key) || strategy === "max_boundary") {
        result[key] = synthesizeFromSchema(propSchema, strategy, rng, depth + 1, root);
      }
    }
    return result;
  }
  return null;
}

interface NextDecision {
  kind: "decision";
  actorId: string;
  opportunityId: string;
  actionSchema: string;
  instructions: string;
}
type NextCommunication = CommunicationPhase;
interface NextAutomatic {
  kind: "automatic";
  trigger: unknown;
}
interface NextTerminal {
  kind: "terminal";
}
type NextOutput = NextDecision | NextCommunication | NextAutomatic | NextTerminal;

export async function runAdversarialFuzzRollout(
  artifact: BuiltCompetitionPackage,
  commission: HouseCommission,
  options: {
    gameCount?: number;
    maxStepsPerGame?: number;
    invoke?: typeof runCompetitionOperation;
    signal?: AbortSignal;
  } = {},
): Promise<FuzzRolloutSummary> {
  const game = artifact.manifest.game;
  const roster = competitionRoster(game.seatCount);
  const invoke = options.invoke ?? runCompetitionOperation;
  const gameCount = Math.max(5, Math.min(10, options.gameCount ?? 6));
  const maxSteps = options.maxStepsPerGame ?? Math.max(500, roster.length * 100);
  const maxConsecutiveAutomatic = 32;
  const strategies: FuzzStrategy[] = ["random", "all_pass", "min_boundary", "max_boundary", "random", "random", "random", "all_pass", "min_boundary", "max_boundary"];
  const policyById = new Map(game.communication.map(policy => [policy.id, policy]));

  const summary: FuzzRolloutSummary = {
    gamesAttempted: 0,
    gamesCompleted: 0,
    totalSteps: 0,
    replayChecks: 0,
    privacyChecks: 0,
    schemaChecks: 0,
    failures: [],
    games: [],
    capturedStates: [],
  };

  const captureOnce = (label: string, state: FuzzCapturedState) => {
    if (!summary.capturedStates.some(item => item.label === label)) {
      summary.capturedStates.push(state);
    }
  };

  for (let gameIndex = 0; gameIndex < gameCount; gameIndex++) {
    options.signal?.throwIfAborted();
    const strategy = strategies[gameIndex % strategies.length]!;
    const seed = `fuzz-${gameIndex + 1}-${strategy}`;
    const rng = mulberry32(hashSeed(seed));
    summary.gamesAttempted++;
    const policyCounts = new Map<string, number>();
    let steps = 0;
    let terminated = false;
    let failure: string | undefined;
    let orderedPlayerIds: string[] | undefined;

    try {
      const init = await invoke({
        package: artifact,
        operation: "initialize",
        body: { seed, roster, commission, config: game.config },
      });
      const initOut = init.output as { state: unknown; events: unknown[] };
      let state = initOut.state;
      const events: unknown[] = [...initOut.events];

      // Capture opening rules scene input from the first game
      if (gameIndex === 0) {
        const obs = (await invoke({
          package: artifact,
          operation: "observe",
          body: { state, audience: { kind: "shared" }, events },
        })).output as { observation: unknown; visibleEvents?: unknown[] };
        captureOnce("opening_rules", {
          label: "opening_rules",
          kind: "rules",
          observation: obs.observation,
          events: obs.visibleEvents ?? [],
        });
      }

      let consecutiveAutomatic = 0;
      while (steps < maxSteps) {
        options.signal?.throwIfAborted();
        const nextResult = (await invoke({
          package: artifact,
          operation: "next",
          body: { state },
        })).output as NextOutput;

        if (nextResult.kind === "terminal") {
          terminated = true;
          break;
        }
        steps++;
        summary.totalSteps++;

        if (nextResult.kind === "communication") {
          consecutiveAutomatic = 0;
          const policy = policyById.get(nextResult.policyId);
          if (!policy) {
            throw new Error(`Undeclared communication policy "${nextResult.policyId}" requested at step ${steps}`);
          }
          assertCommunicationPhaseMatchesPolicy(nextResult, policy, roster);
          const used = (policyCounts.get(nextResult.policyId) ?? 0) + 1;
          policyCounts.set(nextResult.policyId, used);
          if (used > policy.maxOccurrences) {
            throw new Error(`Communication policy "${nextResult.policyId}" exceeded maxOccurrences (${used}/${policy.maxOccurrences})`);
          }
          if (gameIndex === 0 && !summary.capturedStates.some(item => item.kind === "conversation")) {
            const obs = (await invoke({
              package: artifact,
              operation: "observe",
              body: { state, audience: { kind: "combined" }, events },
            })).output as { observation: unknown; visibleEvents?: unknown[] };
            captureOnce("conversation_window", {
              label: "conversation_window",
              kind: "conversation",
              observation: obs.observation,
              events: obs.visibleEvents ?? [],
            });
          }
          const moved = (await invoke({
            package: artifact,
            operation: "propose",
            body: { state, command: { kind: "communication_completed", phaseId: nextResult.phaseId } },
          })).output as { state: unknown; events: unknown[] };
          state = moved.state;
          events.push(...moved.events);
        } else if (nextResult.kind === "automatic") {
          consecutiveAutomatic++;
          if (consecutiveAutomatic > maxConsecutiveAutomatic) {
            throw new Error(`Package advanced too many consecutive automatic steps without a decision (${consecutiveAutomatic})`);
          }
          const moved = (await invoke({
            package: artifact,
            operation: "propose",
            body: { state, command: { kind: "automatic", trigger: nextResult.trigger } },
          })).output as { state: unknown; events: unknown[] };
          state = moved.state;
          events.push(...moved.events);
        } else if (nextResult.kind === "decision") {
          consecutiveAutomatic = 0;
          if (!roster.includes(nextResult.actorId)) {
            throw new Error(`Decision requested unknown actor "${nextResult.actorId}" outside roster`);
          }
          let parsedSchema: Record<string, unknown>;
          try {
            parsedSchema = parseFixtureObject(nextResult.actionSchema, "Fuzz actionSchema");
            summary.schemaChecks++;
          } catch (error) {
            throw new Error(`Invalid actionSchema JSON at step ${steps} (${nextResult.opportunityId}): ${error instanceof Error ? error.message : String(error)}`);
          }

          // Privacy & context checks on early decisions and periodically on longer rollouts
          if (steps <= 2 || (steps <= 50 ? steps % 10 === 0 : steps % 25 === 0)) {
            const actorObs = (await invoke({
              package: artifact,
              operation: "observe",
              body: { state, audience: { kind: "seat", playerId: nextResult.actorId }, events },
            })).output as { observation: unknown; visibleEvents?: unknown[] };
            const sharedObs = (await invoke({
              package: artifact,
              operation: "observe",
              body: { state, audience: { kind: "shared" }, events },
            })).output as { observation: unknown; visibleEvents?: unknown[] };
            const otherSeat = roster.find(seat => seat !== nextResult.actorId);
            if (otherSeat) {
              await invoke({
                package: artifact,
                operation: "observe",
                body: { state, audience: { kind: "seat", playerId: otherSeat }, events },
              });
            }
            await invoke({
              package: artifact,
              operation: "compose_context",
              body: {
                kind: "context",
                observation: actorObs.observation,
                actorId: nextResult.actorId,
                opportunity: { id: nextResult.opportunityId, kind: "action", instructions: nextResult.instructions },
                dialogue: [],
              },
            });
            // Ensure observations serialize cleanly and shared observation is valid
            canonicalDigest(sharedObs.observation);
            summary.privacyChecks++;
          }

          // Synthesize a legal action; retry a few schema samples if the first is rejected as invalid_action.
          let acceptedMove: { state: unknown; events: unknown[] } | null = null;
          let lastRejection: string | undefined;
          const attemptStrategies: FuzzStrategy[] = [strategy, "random", "min_boundary", "max_boundary", "all_pass", "random"];
          for (const candidateStrategy of attemptStrategies) {
            let action: unknown;
            try {
              action = synthesizeFromSchema(parsedSchema, candidateStrategy, rng);
              validateValue(parsedSchema, action, "synthesized fuzz action");
            } catch (error) {
              lastRejection = `Synthesized action did not satisfy actionSchema: ${error instanceof Error ? error.message : String(error)}`;
              continue;
            }
            try {
              acceptedMove = (await invoke({
                package: artifact,
                operation: "propose",
                body: {
                  state,
                  command: {
                    kind: "action",
                    actorId: nextResult.actorId,
                    opportunityId: nextResult.opportunityId,
                    action,
                  },
                },
              })).output as { state: unknown; events: unknown[] };
              break;
            } catch (error) {
              if (error instanceof CompetitionRuntimeError && error.code === "invalid_action") {
                lastRejection = error.message;
                continue;
              }
              throw error;
            }
          }
          if (!acceptedMove) {
            throw new Error(`No legal action succeeded for ${nextResult.actorId}/${nextResult.opportunityId} at step ${steps} (${lastRejection ?? "rejected"})`);
          }
          state = acceptedMove.state;
          events.push(...acceptedMove.events);

          if (gameIndex === 0 && !summary.capturedStates.some(item => item.kind === "play")) {
            const obs = (await invoke({
              package: artifact,
              operation: "observe",
              body: { state, audience: { kind: "combined" }, events },
            })).output as { observation: unknown; visibleEvents?: unknown[] };
            captureOnce("midgame_play", {
              label: "midgame_play",
              kind: "play",
              observation: obs.observation,
              events: obs.visibleEvents ?? acceptedMove.events,
            });
          }
        }

        // Periodic replay parity check
        if (steps <= 50 ? steps % 10 === 0 : steps % 25 === 0) {
          const replayed = (await invoke({
            package: artifact,
            operation: "replay",
            body: { events },
          })).output as { state: unknown };
          if (canonicalDigest(replayed.state) !== canonicalDigest(state)) {
            throw new Error(`Replay hash mismatch at step ${steps}: replay(events) diverged from propose() state`);
          }
          summary.replayChecks++;
        }
      }

      if (!terminated) {
        throw new Error(`Game did not terminate within ${maxSteps} steps under ${strategy} strategy`);
      }

      // Final full replay hash parity check
      const finalReplayed = (await invoke({
        package: artifact,
        operation: "replay",
        body: { events },
      })).output as { state: unknown };
      if (canonicalDigest(finalReplayed.state) !== canonicalDigest(state)) {
        throw new Error(`Terminal replay hash mismatch: replay(events) diverged from terminal state`);
      }
      summary.replayChecks++;

      // Final result validation
      const resultOut = (await invoke({
        package: artifact,
        operation: "result",
        body: { state },
      })).output as { orderedPlayerIds: string[] };
      orderedPlayerIds = resultOut.orderedPlayerIds;
      resultFromRanking(roster, orderedPlayerIds, commission.outcome);

      if (gameIndex === 0) {
        const obs = (await invoke({
          package: artifact,
          operation: "observe",
          body: { state, audience: { kind: "combined" }, events },
        })).output as { observation: unknown; visibleEvents?: unknown[] };
        captureOnce("terminal_results", {
          label: "terminal_results",
          kind: "results",
          observation: obs.observation,
          events: obs.visibleEvents ?? [],
          orderedPlayerIds,
        });
      }

      summary.gamesCompleted++;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      summary.failures.push(`[${seed}] ${failure}`);
    }

    summary.games.push({ seed, strategy, steps, terminated, orderedPlayerIds, failure });
  }

  return summary;
}
