import {
  assertCommunicationPhaseMatchesPolicy,
  assertMinglePhaseMatchesPolicy,
  type CommunicationPhase,
  type MinglePhase,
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

const MAX_SCHEMA_SYNTHESIS_DEPTH = 128;
const MAX_INTERSECT_DEPTH = 64;

function stripSchemaMetadata(schema: JsonSchema): JsonSchema {
  const { description: _desc, title: _title, $defs: _defs, definitions: _definitions, ...constraints } = schema;
  return constraints;
}

let nextSchemaObjectId = 1;
const schemaObjectIds = new WeakMap<object, number>();
const schemaIdentityCache = new WeakMap<object, string>();

function getSchemaObjectId(obj: object): number {
  let id = schemaObjectIds.get(obj);
  if (id === undefined) {
    id = nextSchemaObjectId++;
    schemaObjectIds.set(obj, id);
  }
  return id;
}

function encodeSchemaFieldForKey(key: string, value: unknown, active: Set<object>): unknown {
  if (key === "properties" || key === "patternProperties") {
    if (!isRecord(value)) return value;
    const entries: Array<[string, unknown]> = [];
    for (const propKey of Object.keys(value).sort()) {
      const child = value[propKey];
      entries.push([propKey, isRecord(child) ? schemaIdentityKeyInternal(child, active) : child]);
    }
    return entries;
  }
  if (key === "allOf" || key === "anyOf" || key === "oneOf" || key === "prefixItems") {
    if (!Array.isArray(value)) return value;
    return value.map((item) => (isRecord(item) ? schemaIdentityKeyInternal(item, active) : item));
  }
  if (
    key === "items"
    || key === "additionalProperties"
    || key === "not"
    || key === "if"
    || key === "then"
    || key === "else"
    || key === "contains"
    || key === "propertyNames"
  ) {
    return isRecord(value) ? schemaIdentityKeyInternal(value, active) : value;
  }
  if (key === "required" && Array.isArray(value)) {
    return [...value].filter((item): item is string => typeof item === "string").sort();
  }
  return value;
}

function computeStructuralSchemaKey(constraints: JsonSchema, active: Set<object>): string {
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(constraints).sort()) {
    entries.push([key, encodeSchemaFieldForKey(key, constraints[key], active)]);
  }
  return `struct:${canonicalDigest(entries)}`;
}

function schemaIdentityKeyInternal(schema: JsonSchema, active: Set<object>): string {
  const cached = schemaIdentityCache.get(schema);
  if (cached !== undefined) return cached;
  if (active.has(schema)) return `cycle:${getSchemaObjectId(schema)}`;

  const constraints = stripSchemaMetadata(schema);
  if (typeof constraints.$ref === "string") {
    const { $ref: ref, ...siblings } = constraints;
    if (Object.keys(siblings).length === 0) {
      const key = `ref:${ref}`;
      schemaIdentityCache.set(schema, key);
      return key;
    }
    active.add(schema);
    const sibKey = computeStructuralSchemaKey(siblings, active);
    active.delete(schema);
    const key = `ref:${ref}:${sibKey}`;
    if (!sibKey.includes("cycle:")) schemaIdentityCache.set(schema, key);
    return key;
  }

  active.add(schema);
  const key = computeStructuralSchemaKey(constraints, active);
  active.delete(schema);
  if (!key.includes("cycle:")) schemaIdentityCache.set(schema, key);
  return key;
}

function schemaIdentityKey(schema: JsonSchema): string {
  return schemaIdentityKeyInternal(schema, new Set());
}

const ALL_JSON_SCHEMA_TYPES = ["null", "boolean", "integer", "number", "string", "array", "object"] as const;

function removeJsonSchemaType(currentType: unknown, forbiddenType: string): unknown {
  if (currentType === undefined) {
    return ALL_JSON_SCHEMA_TYPES.filter((candidate) => candidate !== forbiddenType);
  }
  if (typeof currentType === "string") {
    return currentType === forbiddenType ? [] : currentType;
  }
  if (Array.isArray(currentType)) {
    const remaining = currentType.filter((candidate) => candidate !== forbiddenType);
    if (remaining.length === 1) return remaining[0];
    return remaining;
  }
  return currentType;
}

function isProvablyUnsatisfiable(schema: unknown, root: unknown): boolean {
  if (schema === false) return true;
  if (!isRecord(schema)) return false;
  if (Array.isArray(schema.type) && schema.type.length === 0) return true;
  if (Array.isArray(schema.enum) && schema.enum.length === 0) return true;
  if ("const" in schema) {
    const { const: constVal, ...rest } = schema;
    if (!matchesEnclosingSchema(constVal, rest, root)) return true;
  }
  return false;
}

function unorderedPairKey(leftKey: string, rightKey: string): string {
  return leftKey <= rightKey ? `${leftKey}|${rightKey}` : `${rightKey}|${leftKey}`;
}

function matchesJsonSchemaType(value: unknown, schemaType: unknown): boolean {
  if (schemaType === undefined) return true;
  const types = Array.isArray(schemaType)
    ? schemaType.filter((item): item is string => typeof item === "string")
    : typeof schemaType === "string"
      ? [schemaType]
      : null;
  if (types === null) return true;
  if (types.length === 0) return false;
  return types.some(type => {
    if (type === "null") return value === null;
    if (type === "boolean") return typeof value === "boolean";
    if (type === "integer") return typeof value === "number" && Number.isInteger(value);
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    if (type === "string") return typeof value === "string";
    if (type === "array") return Array.isArray(value);
    if (type === "object") return isRecord(value);
    return true;
  });
}

/**
 * Root-aware, O(|value| * |reachable schema|) JSON Schema value matcher that resolves ANY local
 * JSON pointer (including `#/properties/...` and `#/$defs/...`) strictly on demand for keys/items
 * actually present in `value` — avoiding Ajv compilation blowups on memoized intersection DAGs
 * while validating nested objects, arrays, `additionalProperties: false`, and combinators.
 */
function matchesEnclosingSchema(
  value: unknown,
  rawSchema: unknown,
  root: unknown,
  depth = 0,
): boolean {
  const memo = new Map<string, boolean>();
  const active = new Set<string>();
  const valueIds = new WeakMap<object, number>();
  let nextValueId = 1;
  const getValueKey = (val: unknown): string => {
    if (val !== null && typeof val === "object") {
      let id = valueIds.get(val);
      if (id === undefined) {
        id = nextValueId++;
        valueIds.set(val, id);
      }
      return `obj:${id}`;
    }
    return `prim:${typeof val}:${String(val)}`;
  };
  const getSchemaId = (schemaObj: object): number => {
    let id = schemaObjectIds.get(schemaObj);
    if (id === undefined) {
      id = nextSchemaObjectId++;
      schemaObjectIds.set(schemaObj, id);
    }
    return id;
  };

  const evalSchema = (val: unknown, currentRaw: unknown, currentDepth: number): boolean => {
    if (currentDepth > MAX_SCHEMA_SYNTHESIS_DEPTH) return false;
    if (typeof currentRaw === "boolean") return currentRaw;
    if (!isRecord(currentRaw)) return true;

    const cacheKey = `${getValueKey(val)}@${getSchemaId(currentRaw)}`;
    const cached = memo.get(cacheKey);
    if (cached !== undefined) return cached;
    if (active.has(cacheKey)) return false;
    active.add(cacheKey);

    const finish = (result: boolean): boolean => {
      active.delete(cacheKey);
      memo.set(cacheKey, result);
      return result;
    };

    if (typeof currentRaw.$ref === "string") {
      const target = resolveLocalSchemaRef(root, currentRaw.$ref);
      if (target === null || !evalSchema(val, target, currentDepth + 1)) {
        return finish(false);
      }
      const { $ref: _ref, ...rest } = currentRaw;
      const siblings = stripSchemaMetadata(rest);
      return finish(
        Object.keys(siblings).length === 0
          ? true
          : evalSchema(val, siblings, currentDepth + 1),
      );
    }

    const schema = currentRaw;
    if (!matchesJsonSchemaType(val, schema.type)) return finish(false);
    if ("const" in schema && canonicalDigest(val) !== canonicalDigest(schema.const)) return finish(false);
    if (Array.isArray(schema.enum)) {
      const digest = canonicalDigest(val);
      if (!schema.enum.some((candidate) => canonicalDigest(candidate) === digest)) return finish(false);
    }
    if (Array.isArray(schema.allOf)) {
      for (const part of schema.allOf) {
        if (!evalSchema(val, part, currentDepth + 1)) return finish(false);
      }
    }
    if (Array.isArray(schema.anyOf)) {
      if (!schema.anyOf.some((variant) => evalSchema(val, variant, currentDepth + 1))) {
        return finish(false);
      }
    }
    if (Array.isArray(schema.oneOf)) {
      let matches = 0;
      for (const variant of schema.oneOf) {
        if (evalSchema(val, variant, currentDepth + 1)) {
          matches++;
          if (matches > 1) return finish(false);
        }
      }
      if (matches !== 1) return finish(false);
    }
    if ("not" in schema && evalSchema(val, schema.not, currentDepth + 1)) {
      return finish(false);
    }
    if ("if" in schema) {
      if (evalSchema(val, schema.if, currentDepth + 1)) {
        if ("then" in schema && !evalSchema(val, schema.then, currentDepth + 1)) return finish(false);
      } else if ("else" in schema && !evalSchema(val, schema.else, currentDepth + 1)) {
        return finish(false);
      }
    }

    if (typeof val === "string") {
      if (typeof schema.minLength === "number" && [...val].length < schema.minLength) return finish(false);
      if (typeof schema.maxLength === "number" && [...val].length > schema.maxLength) return finish(false);
      if (typeof schema.pattern === "string") {
        try {
          if (!new RegExp(schema.pattern, "u").test(val)) return finish(false);
        } catch {
          return finish(false);
        }
      }
    } else if (typeof val === "number") {
      if (!Number.isFinite(val)) return finish(false);
      if (typeof schema.minimum === "number" && val < schema.minimum) return finish(false);
      if (typeof schema.exclusiveMinimum === "number" && val <= schema.exclusiveMinimum) return finish(false);
      if (typeof schema.maximum === "number" && val > schema.maximum) return finish(false);
      if (typeof schema.exclusiveMaximum === "number" && val >= schema.exclusiveMaximum) return finish(false);
      if (typeof schema.multipleOf === "number") {
        if (schema.multipleOf === 0) return finish(false);
        const ratio = val / schema.multipleOf;
        // Match Ajv's exact default `multipleOf` runtime check (`res !== parseInt(res)`).
        if (ratio !== parseInt(String(ratio), 10)) return finish(false);
      }
    } else if (Array.isArray(val)) {
      if (typeof schema.minItems === "number" && val.length < schema.minItems) return finish(false);
      if (typeof schema.maxItems === "number" && val.length > schema.maxItems) return finish(false);
      if (schema.uniqueItems === true) {
        const seen = new Set<string>();
        for (const item of val) {
          const digest = canonicalDigest(item);
          if (seen.has(digest)) return finish(false);
          seen.add(digest);
        }
      }
      const prefixItems = Array.isArray(schema.prefixItems) ? schema.prefixItems : null;
      for (let i = 0; i < val.length; i++) {
        if (prefixItems && i < prefixItems.length) {
          if (!evalSchema(val[i], prefixItems[i], currentDepth + 1)) return finish(false);
        } else if ("items" in schema) {
          if (!evalSchema(val[i], schema.items, currentDepth + 1)) return finish(false);
        }
      }
      if ("contains" in schema) {
        let count = 0;
        for (const item of val) {
          if (evalSchema(item, schema.contains, currentDepth + 1)) count++;
        }
        const minContains = typeof schema.minContains === "number" ? schema.minContains : 1;
        const maxContains = typeof schema.maxContains === "number" ? schema.maxContains : Infinity;
        if (count < minContains || count > maxContains) return finish(false);
      }
    } else if (isRecord(val)) {
      const keys = Object.keys(val);
      if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) return finish(false);
      if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) return finish(false);
      if (Array.isArray(schema.required)) {
        for (const req of schema.required) {
          if (typeof req === "string" && !Object.hasOwn(val, req)) return finish(false);
        }
      }
      if (isRecord(schema.dependentRequired)) {
        for (const [trigger, deps] of Object.entries(schema.dependentRequired)) {
          if (Object.hasOwn(val, trigger) && Array.isArray(deps)) {
            for (const dep of deps) {
              if (typeof dep === "string" && !Object.hasOwn(val, dep)) return finish(false);
            }
          }
        }
      }
      if ("propertyNames" in schema) {
        for (const key of keys) {
          if (!evalSchema(key, schema.propertyNames, currentDepth + 1)) return finish(false);
        }
      }
      const props = isRecord(schema.properties) ? schema.properties : null;
      const patternEntries = isRecord(schema.patternProperties)
        ? Object.entries(schema.patternProperties).map(([pat, patSchema]) => {
            try {
              return { regex: new RegExp(pat, "u"), schema: patSchema };
            } catch {
              return null;
            }
          })
        : null;
      for (const key of keys) {
        let matched = false;
        if (props && Object.hasOwn(props, key)) {
          matched = true;
          if (!evalSchema(val[key], props[key], currentDepth + 1)) return finish(false);
        }
        if (patternEntries) {
          for (const entry of patternEntries) {
            if (!entry) return finish(false);
            if (entry.regex.test(key)) {
              matched = true;
              if (!evalSchema(val[key], entry.schema, currentDepth + 1)) return finish(false);
            }
          }
        }
        if (!matched) {
          if (schema.additionalProperties === false) {
            return finish(false);
          }
          if (isRecord(schema.additionalProperties)) {
            if (!evalSchema(val[key], schema.additionalProperties, currentDepth + 1)) return finish(false);
          }
        }
      }
    }
    return finish(true);
  };

  return evalSchema(value, rawSchema, depth);
}

function compatibleEnumValues(schema: JsonSchema, root: unknown): unknown[] | null {
  if (!Array.isArray(schema.enum)) return null;
  const { enum: _enum, ...enclosing } = schema;
  return schema.enum.filter(item => matchesEnclosingSchema(item, enclosing, root));
}

interface TrackedIntersection {
  schema: JsonSchema;
  cycleDeps: Set<string>;
  depthCapped: boolean;
}

function intersectSchemasTracked(
  leftRaw: JsonSchema,
  rightRaw: JsonSchema,
  root: unknown,
  depth = 0,
  activePairKeys: ReadonlySet<string> = new Set(),
  memo: Map<string, JsonSchema> = new Map(),
): TrackedIntersection {
  if (leftRaw === rightRaw) return { schema: leftRaw, cycleDeps: new Set(), depthCapped: false };
  const leftConstraints = stripSchemaMetadata(leftRaw);
  const rightConstraints = stripSchemaMetadata(rightRaw);
  if (Object.keys(leftConstraints).length === 0) return { schema: rightRaw, cycleDeps: new Set(), depthCapped: false };
  if (Object.keys(rightConstraints).length === 0) return { schema: leftRaw, cycleDeps: new Set(), depthCapped: false };

  // Track stable ($ref + sibling constraints) identities BEFORE dereferencing so constrained
  // recursive references never evade cycle detection by materializing fresh merged objects.
  const leftKey = schemaIdentityKey(leftRaw);
  const rightKey = schemaIdentityKey(rightRaw);
  if (leftKey === rightKey) return { schema: leftRaw, cycleDeps: new Set(), depthCapped: false };
  const rawPair = unorderedPairKey(leftKey, rightKey);
  const cached = memo.get(rawPair);
  if (cached !== undefined) {
    return { schema: cached, cycleDeps: new Set(), depthCapped: false };
  }
  if (activePairKeys.has(rawPair)) {
    return { schema: { allOf: [leftRaw, rightRaw] }, cycleDeps: new Set([rawPair]), depthCapped: false };
  }
  if (depth > MAX_INTERSECT_DEPTH) {
    return { schema: { allOf: [leftRaw, rightRaw] }, cycleDeps: new Set(), depthCapped: true };
  }
  const pairsWithRaw = new Set(activePairKeys);
  pairsWithRaw.add(rawPair);

  const cycleDeps = new Set<string>();
  let depthCapped = false;
  const absorb = (child: TrackedIntersection) => {
    for (const dep of child.cycleDeps) cycleDeps.add(dep);
    if (child.depthCapped) depthCapped = true;
    return child.schema;
  };

  const resolvedA = derefSchemaWithRefs(leftRaw, root, depth + 1, pairsWithRaw, memo);
  if (resolvedA) {
    for (const dep of resolvedA.cycleDeps) cycleDeps.add(dep);
    if (resolvedA.depthCapped) depthCapped = true;
  }
  const resolvedB = derefSchemaWithRefs(rightRaw, root, depth + 1, pairsWithRaw, memo);
  if (resolvedB) {
    for (const dep of resolvedB.cycleDeps) cycleDeps.add(dep);
    if (resolvedB.depthCapped) depthCapped = true;
  }
  const a = resolvedA?.schema ?? leftRaw;
  const b = resolvedB?.schema ?? rightRaw;

  const finalizeIntersection = (result: JsonSchema, derefPair?: string): TrackedIntersection => {
    cycleDeps.delete(rawPair);
    if (derefPair) cycleDeps.delete(derefPair);
    // Keep only dependencies on pairs that were ALREADY active in a caller above this frame.
    const escaped = new Set<string>();
    for (const dep of cycleDeps) {
      if (activePairKeys.has(dep)) escaped.add(dep);
    }
    if (escaped.size === 0 && !depthCapped) {
      memo.set(rawPair, result);
      if (derefPair && derefPair !== rawPair) memo.set(derefPair, result);
    }
    return { schema: result, cycleDeps: escaped, depthCapped };
  };

  if (a === b) {
    const result = typeof leftConstraints.$ref === "string" && Object.keys(leftConstraints).length === 1
      ? leftRaw
      : a;
    return finalizeIntersection(result);
  }
  const derefPair = unorderedPairKey(schemaIdentityKey(a), schemaIdentityKey(b));
  const cachedDeref = derefPair !== rawPair ? memo.get(derefPair) : undefined;
  if (cachedDeref !== undefined) {
    return finalizeIntersection(cachedDeref, derefPair);
  }
  if (derefPair !== rawPair && pairsWithRaw.has(derefPair)) {
    cycleDeps.add(derefPair);
    return finalizeIntersection({ allOf: [leftRaw, rightRaw] });
  }
  const nextPairs = new Set(pairsWithRaw);
  nextPairs.add(derefPair);
  const merged: JsonSchema = { ...a, ...b };

  if (Array.isArray(a.allOf) && Array.isArray(b.allOf)) {
    merged.allOf = [...a.allOf, ...b.allOf];
  } else if (Array.isArray(a.allOf)) {
    merged.allOf = a.allOf;
  }

  if ("const" in a && "const" in b) {
    if (canonicalDigest(a.const) !== canonicalDigest(b.const)) {
      merged.type = [];
    }
    merged.const = a.const;
  } else if ("const" in a) {
    merged.const = a.const;
  } else if ("const" in b) {
    merged.const = b.const;
  }

  if (Array.isArray(a.enum) && Array.isArray(b.enum)) {
    const bDigests = new Set(b.enum.map(canonicalDigest));
    merged.enum = a.enum.filter(item => bDigests.has(canonicalDigest(item)));
  } else if (Array.isArray(a.enum)) {
    merged.enum = a.enum;
  } else if (Array.isArray(b.enum)) {
    merged.enum = b.enum;
  }

  if (a.type !== undefined && b.type !== undefined) {
    const aTypes = Array.isArray(a.type) ? a.type : [a.type];
    const bTypes = Array.isArray(b.type) ? b.type : [b.type];
    const common: unknown[] = [];
    for (const candidate of aTypes) {
      if (bTypes.includes(candidate) || (candidate === "integer" && bTypes.includes("number"))) {
        if (!common.includes(candidate)) common.push(candidate);
      }
    }
    for (const candidate of bTypes) {
      if (candidate === "integer" && aTypes.includes("number") && !common.includes("integer")) {
        common.push("integer");
      }
    }
    if (common.length === 1) merged.type = common[0];
    else if (common.length > 1) merged.type = common;
    else merged.type = [];
  } else if (a.type !== undefined) {
    merged.type = a.type;
  }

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
    merged.items = absorb(intersectSchemasTracked(a.items, b.items, root, depth + 1, nextPairs, memo));
  } else if (isRecord(a.items)) {
    merged.items = a.items;
  }

  // Preserve closed-object (`additionalProperties: false`) constraints across BOTH operands:
  // any key disallowed by a closed operand cannot survive in `merged.properties` (and if required,
  // makes the intersection unsatisfiable).
  const aClosed = a.additionalProperties === false;
  const bClosed = b.additionalProperties === false;
  if (aClosed || bClosed) {
    merged.additionalProperties = false;
  } else if (isRecord(a.additionalProperties) && isRecord(b.additionalProperties)) {
    merged.additionalProperties = absorb(
      intersectSchemasTracked(a.additionalProperties, b.additionalProperties, root, depth + 1, nextPairs, memo),
    );
  } else if (isRecord(a.additionalProperties)) {
    merged.additionalProperties = a.additionalProperties;
  } else if (isRecord(b.additionalProperties)) {
    merged.additionalProperties = b.additionalProperties;
  }

  if (isRecord(a.properties) || isRecord(b.properties)) {
    const aProps = isRecord(a.properties) ? a.properties : {};
    const bProps = isRecord(b.properties) ? b.properties : {};
    const props: Record<string, unknown> = {};
    const allKeys = new Set([...Object.keys(aProps), ...Object.keys(bProps)]);
    for (const key of allKeys) {
      const inA = Object.hasOwn(aProps, key);
      const inB = Object.hasOwn(bProps, key);
      if (aClosed && !inA) continue;
      if (bClosed && !inB) continue;
      if (inA && inB) {
        const aVal = aProps[key];
        const bVal = bProps[key];
        props[key] = aVal === false || bVal === false
          ? false
          : isRecord(aVal) && isRecord(bVal)
            ? absorb(intersectSchemasTracked(aVal, bVal, root, depth + 1, nextPairs, memo))
            : isRecord(aVal)
              ? aVal
              : bVal;
      } else if (inA) {
        props[key] = isRecord(aProps[key]) && isRecord(b.additionalProperties)
          ? absorb(intersectSchemasTracked(aProps[key], b.additionalProperties, root, depth + 1, nextPairs, memo))
          : aProps[key];
      } else {
        props[key] = isRecord(bProps[key]) && isRecord(a.additionalProperties)
          ? absorb(intersectSchemasTracked(bProps[key], a.additionalProperties, root, depth + 1, nextPairs, memo))
          : bProps[key];
      }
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
    const mergedProps = isRecord(merged.properties) ? merged.properties : {};
    if (
      (aClosed && [...req].some((key) => !isRecord(a.properties) || !Object.hasOwn(a.properties, key)))
      || (bClosed && [...req].some((key) => !isRecord(b.properties) || !Object.hasOwn(b.properties, key)))
      || (merged.additionalProperties === false && [...req].some((key) => !Object.hasOwn(mergedProps, key)))
      || [...req].some((key) => isProvablyUnsatisfiable(mergedProps[key], root))
    ) {
      // Object-only keyword conflicts only eliminate `"object"`, preserving valid non-object types.
      merged.type = removeJsonSchemaType(merged.type, "object");
    }
  }

  if (Array.isArray(merged.enum)) {
    const filteredEnum = (compatibleEnumValues(merged, root) ?? []).filter(
      (item) => matchesEnclosingSchema(item, a, root) && matchesEnclosingSchema(item, b, root),
    );
    merged.enum = filteredEnum;
    if (filteredEnum.length === 0) {
      merged.type = [];
    }
  }

  return finalizeIntersection(merged, derefPair);
}

function intersectSchemas(
  leftRaw: JsonSchema,
  rightRaw: JsonSchema,
  root: unknown,
  depth = 0,
  activePairKeys: ReadonlySet<string> = new Set(),
  memo: Map<string, JsonSchema> = new Map(),
): JsonSchema {
  return intersectSchemasTracked(leftRaw, rightRaw, root, depth, activePairKeys, memo).schema;
}

function derefSchemaWithRefs(
  schema: unknown,
  root: unknown,
  depth = 0,
  activePairKeys: ReadonlySet<string> = new Set(),
  memo: Map<string, JsonSchema> = new Map(),
): { schema: JsonSchema; refs: string[]; cycleDeps: Set<string>; depthCapped: boolean } | null {
  let current = schema;
  const seen = new Set<string>();
  const refs: string[] = [];
  const cycleDeps = new Set<string>();
  let depthCapped = false;
  while (isRecord(current) && typeof current.$ref === "string") {
    if (seen.has(current.$ref)) return null;
    seen.add(current.$ref);
    refs.push(current.$ref);
    const target = resolveLocalSchemaRef(root, current.$ref);
    if (!isRecord(target)) return null;
    const { $ref: _ref, ...rest } = current;
    const siblings = stripSchemaMetadata(rest);
    if (Object.keys(siblings).length > 0) {
      const nextPairs = new Set(activePairKeys);
      nextPairs.add(unorderedPairKey(schemaIdentityKey(current), schemaIdentityKey(target)));
      const tracked = intersectSchemasTracked(target, siblings, root, depth + 1, nextPairs, memo);
      for (const dep of tracked.cycleDeps) cycleDeps.add(dep);
      if (tracked.depthCapped) depthCapped = true;
      current = tracked.schema;
    } else {
      current = target;
    }
  }
  return isRecord(current) ? { schema: current, refs, cycleDeps, depthCapped } : null;
}

function derefSchema(
  schema: unknown,
  root: unknown,
  depth = 0,
  activePairKeys: ReadonlySet<string> = new Set(),
  memo: Map<string, JsonSchema> = new Map(),
): JsonSchema | null {
  return derefSchemaWithRefs(schema, root, depth, activePairKeys, memo)?.schema ?? null;
}

function collectImmediateRefs(schema: unknown): string[] {
  if (!isRecord(schema)) return [];
  const refs = new Set<string>();
  if (typeof schema.$ref === "string") refs.add(schema.$ref);
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      if (isRecord(part) && typeof part.$ref === "string") refs.add(part.$ref);
    }
  }
  return [...refs];
}

function collectVariantRefs(variant: unknown, root: unknown): string[] {
  const refs = new Set<string>(collectImmediateRefs(variant));
  const resolved = derefSchemaWithRefs(variant, root);
  if (resolved) {
    for (const ref of resolved.refs) refs.add(ref);
    if (Array.isArray(resolved.schema.allOf)) {
      for (const part of resolved.schema.allOf) {
        const resolvedPart = derefSchemaWithRefs(part, root);
        if (resolvedPart) {
          for (const ref of resolvedPart.refs) refs.add(ref);
        }
      }
    }
  }
  return [...refs];
}

interface UnblockedTerminationEntry {
  cost: number;
  usedRefs: ReadonlySet<string>;
  usedMemoKeys: ReadonlySet<string>;
  usedObjects: ReadonlySet<object>;
  maxRelDepth: number;
}

function isDisjointFromBlocked(usedRefs: ReadonlySet<string>, blockedRefs: ReadonlySet<string>): boolean {
  if (blockedRefs.size === 0 || usedRefs.size === 0) return true;
  if (usedRefs.size <= blockedRefs.size) {
    for (const ref of usedRefs) {
      if (blockedRefs.has(ref)) return false;
    }
  } else {
    for (const ref of blockedRefs) {
      if (usedRefs.has(ref)) return false;
    }
  }
  return true;
}

interface TerminationStepResult {
  cost: number;
  cycleKeys: Set<string>;
  cycleObjects: Set<object>;
  depthCapped: boolean;
  hitBlockedRef: boolean;
  usedRefs: Set<string>;
  usedMemoKeys: Set<string>;
  usedObjects: Set<object>;
  maxRelDepth: number;
}

interface ConditionalTerminationEntry {
  cost: number;
  cycleKeys: Set<string>;
  cycleObjects: Set<object>;
  hitBlockedRef: boolean;
  usedRefs: Set<string>;
  usedMemoKeys: Set<string>;
  usedObjects: Set<object>;
  maxRelDepth: number;
  activeKeySnapshot: Set<string>;
  activeWalkSnapshot: Set<object>;
}

function matchesConditionalEntry(
  entry: ConditionalTerminationEntry,
  activeWalk: ReadonlySet<object>,
  activeMemoKeys: ReadonlySet<string>,
  depth: number,
): boolean {
  if (depth + entry.maxRelDepth > MAX_SCHEMA_SYNTHESIS_DEPTH) return false;
  for (const key of entry.activeKeySnapshot) {
    if (!activeMemoKeys.has(key)) return false;
  }
  for (const key of activeMemoKeys) {
    if (entry.usedMemoKeys.has(key) && !entry.activeKeySnapshot.has(key)) return false;
  }
  for (const obj of entry.activeWalkSnapshot) {
    if (!activeWalk.has(obj)) return false;
  }
  for (const obj of activeWalk) {
    if (entry.usedObjects.has(obj) && !entry.activeWalkSnapshot.has(obj)) return false;
  }
  return true;
}

function schemaTerminationCost(
  rawSchema: unknown,
  root: unknown,
  blockedRefs: ReadonlySet<string>,
  memo: Map<string, number> = new Map(),
  unblockedMemo: Map<string, UnblockedTerminationEntry> = new Map(),
  initialMemoKey?: string,
  intersectionMemo: Map<string, JsonSchema> = new Map(),
): number {
  // Exact-dependency conditional memo keyed by canonical state `(memoKey, activeMemoKeys, activeWalk)`:
  // records the exact `(usedMemoKeys, usedObjects)` consulted by a subtree so both repeated union chains
  // AND diamond DAGs above an outer recursive cycle (`leaf -> cN` / `leaf -> dN`) stay strictly linear.
  const conditionalMemo = new Map<string, ConditionalTerminationEntry[]>();
  const lookupConditional = (
    memoKey: string,
    activeWalk: ReadonlySet<object>,
    activeMemoKeys: ReadonlySet<string>,
    depth: number,
  ): ConditionalTerminationEntry | undefined => {
    const entries = conditionalMemo.get(memoKey);
    if (!entries) return undefined;
    for (const entry of entries) {
      if (matchesConditionalEntry(entry, activeWalk, activeMemoKeys, depth)) {
        return entry;
      }
    }
    return undefined;
  };
  const canReuseUnblocked = (
    entry: UnblockedTerminationEntry,
    activeWalk: ReadonlySet<object>,
    activeMemoKeys: ReadonlySet<string>,
    depth: number,
  ): boolean => {
    if (depth + entry.maxRelDepth > MAX_SCHEMA_SYNTHESIS_DEPTH) return false;
    if (!isDisjointFromBlocked(entry.usedRefs, blockedRefs)) return false;
    for (const key of activeMemoKeys) {
      if (entry.usedMemoKeys.has(key)) return false;
    }
    for (const obj of activeWalk) {
      if (entry.usedObjects.has(obj)) return false;
    }
    return true;
  };

  const compute = (
    node: unknown,
    activeWalk: ReadonlySet<object>,
    depth: number,
    activeMemoKeys: ReadonlySet<string>,
    explicitMemoKey?: string,
  ): TerminationStepResult => {
    if (depth > MAX_SCHEMA_SYNTHESIS_DEPTH || !isRecord(node)) {
      return {
        cost: Infinity,
        cycleKeys: new Set(),
        cycleObjects: new Set(),
        depthCapped: depth > MAX_SCHEMA_SYNTHESIS_DEPTH,
        hitBlockedRef: false,
        usedRefs: new Set(),
        usedMemoKeys: new Set(),
        usedObjects: new Set(),
        maxRelDepth: 0,
      };
    }
    const memoKey = explicitMemoKey ?? schemaIdentityKey(node);
    const usedRefs = new Set<string>();
    const usedMemoKeys = new Set<string>([memoKey]);
    const usedObjects = new Set<object>();
    if (activeMemoKeys.has(memoKey)) {
      return {
        cost: Infinity,
        cycleKeys: new Set([memoKey]),
        cycleObjects: new Set(),
        depthCapped: false,
        hitBlockedRef: false,
        usedRefs,
        usedMemoKeys,
        usedObjects,
        maxRelDepth: 0,
      };
    }
    const cachedConditional = lookupConditional(memoKey, activeWalk, activeMemoKeys, depth);
    if (cachedConditional) {
      return {
        cost: cachedConditional.cost,
        cycleKeys: new Set(cachedConditional.cycleKeys),
        cycleObjects: new Set(cachedConditional.cycleObjects),
        depthCapped: false,
        hitBlockedRef: cachedConditional.hitBlockedRef,
        usedRefs: new Set(cachedConditional.usedRefs),
        usedMemoKeys: new Set(cachedConditional.usedMemoKeys),
        usedObjects: new Set(cachedConditional.usedObjects),
        maxRelDepth: cachedConditional.maxRelDepth,
      };
    }
    const cachedUnblocked = unblockedMemo.get(memoKey);
    if (cachedUnblocked && canReuseUnblocked(cachedUnblocked, activeWalk, activeMemoKeys, depth)) {
      return {
        cost: cachedUnblocked.cost,
        cycleKeys: new Set(),
        cycleObjects: new Set(),
        depthCapped: false,
        hitBlockedRef: false,
        usedRefs: new Set(cachedUnblocked.usedRefs),
        usedMemoKeys: new Set(cachedUnblocked.usedMemoKeys),
        usedObjects: new Set(cachedUnblocked.usedObjects),
        maxRelDepth: cachedUnblocked.maxRelDepth,
      };
    }
    for (const ref of collectImmediateRefs(node)) {
      usedRefs.add(ref);
      if (blockedRefs.has(ref)) {
        return { cost: Infinity, cycleKeys: new Set(), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: true, usedRefs, usedMemoKeys, usedObjects, maxRelDepth: 0 };
      }
    }
    const resolved = derefSchemaWithRefs(node, root, 0, new Set(), intersectionMemo);
    if (!resolved) {
      return { cost: Infinity, cycleKeys: new Set(), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: false, usedRefs, usedMemoKeys, usedObjects, maxRelDepth: 0 };
    }
    for (const ref of resolved.refs) {
      usedRefs.add(ref);
      if (blockedRefs.has(ref)) {
        return { cost: Infinity, cycleKeys: new Set(), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: true, usedRefs, usedMemoKeys, usedObjects, maxRelDepth: 0 };
      }
    }
    const schema = resolved.schema;
    usedObjects.add(schema);
    if (activeWalk.has(schema)) {
      return { cost: Infinity, cycleKeys: new Set(), cycleObjects: new Set([schema]), depthCapped: false, hitBlockedRef: false, usedRefs, usedMemoKeys, usedObjects, maxRelDepth: 0 };
    }

    const nextWalk = new Set(activeWalk);
    nextWalk.add(schema);
    const nextMemoKeys = new Set(activeMemoKeys);
    nextMemoKeys.add(memoKey);

    const finalize = (
      cost: number,
      childCycleKeys: ReadonlySet<string>,
      childCycleObjects: ReadonlySet<object>,
      childDepthCapped: boolean,
      hitBlockedRef: boolean,
      maxRelDepth: number,
    ): TerminationStepResult => {
      const escapedKeys = new Set<string>();
      for (const key of childCycleKeys) {
        if (activeMemoKeys.has(key)) escapedKeys.add(key);
      }
      const escapedObjects = new Set<object>();
      for (const obj of childCycleObjects) {
        if (activeWalk.has(obj)) escapedObjects.add(obj);
      }
      const result: TerminationStepResult = {
        cost,
        cycleKeys: escapedKeys,
        cycleObjects: escapedObjects,
        depthCapped: childDepthCapped,
        hitBlockedRef,
        usedRefs,
        usedMemoKeys,
        usedObjects,
        maxRelDepth,
      };
      if (!childDepthCapped) {
        const activeKeySnapshot = new Set<string>();
        for (const key of activeMemoKeys) {
          if (usedMemoKeys.has(key)) activeKeySnapshot.add(key);
        }
        const activeWalkSnapshot = new Set<object>();
        for (const obj of activeWalk) {
          if (usedObjects.has(obj)) activeWalkSnapshot.add(obj);
        }
        const list = conditionalMemo.get(memoKey) ?? [];
        if (list.length < 32) {
          list.push({
            cost,
            cycleKeys: new Set(escapedKeys),
            cycleObjects: new Set(escapedObjects),
            hitBlockedRef,
            usedRefs: new Set(usedRefs),
            usedMemoKeys: new Set(usedMemoKeys),
            usedObjects: new Set(usedObjects),
            maxRelDepth,
            activeKeySnapshot,
            activeWalkSnapshot,
          });
          conditionalMemo.set(memoKey, list);
        }
        if (escapedKeys.size === 0 && escapedObjects.size === 0 && activeKeySnapshot.size === 0 && activeWalkSnapshot.size === 0) {
          if (activeWalk.size === 0 && activeMemoKeys.size === 0) {
            memo.set(memoKey, cost);
          }
          if (!hitBlockedRef) {
            unblockedMemo.set(memoKey, {
              cost,
              usedRefs: new Set(usedRefs),
              usedMemoKeys: new Set(usedMemoKeys),
              usedObjects: new Set(usedObjects),
              maxRelDepth,
            });
          }
        }
      }
      return result;
    };

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allOf, ...rawEnclosing } = schema;
      let merged: JsonSchema = stripSchemaMetadata(rawEnclosing);
      for (const part of allOf) {
        if (!isRecord(part)) return finalize(Infinity, new Set(), new Set(), false, false, 0);
        const partRefs = collectVariantRefs(part, root);
        for (const ref of partRefs) {
          usedRefs.add(ref);
          if (blockedRefs.has(ref)) return finalize(Infinity, new Set(), new Set(), false, true, 0);
        }
        merged = Object.keys(merged).length > 0 ? intersectSchemas(merged, part, root, 0, new Set(), intersectionMemo) : part;
      }
      const res = compute(merged, nextWalk, depth + 1, nextMemoKeys);
      for (const ref of res.usedRefs) usedRefs.add(ref);
      for (const key of res.usedMemoKeys) usedMemoKeys.add(key);
      for (const obj of res.usedObjects) usedObjects.add(obj);
      return finalize(res.cost, res.cycleKeys, res.cycleObjects, res.depthCapped, res.hitBlockedRef, 1 + res.maxRelDepth);
    }
    if ("const" in schema) {
      const { const: constVal, ...rest } = schema;
      return finalize(matchesEnclosingSchema(constVal, rest, root) ? 0 : Infinity, new Set(), new Set(), false, false, 0);
    }
    if (Array.isArray(schema.enum)) {
      const compatible = compatibleEnumValues(schema, root) ?? [];
      return finalize(compatible.length > 0 ? 0 : Infinity, new Set(), new Set(), false, false, 0);
    }

    const variants = Array.isArray(schema.oneOf)
      ? schema.oneOf
      : Array.isArray(schema.anyOf)
        ? schema.anyOf
        : null;
    if (variants && variants.length > 0) {
      const { oneOf: _oneOf, anyOf: _anyOf, ...rawEnclosing } = schema;
      const enclosing = stripSchemaMetadata(rawEnclosing);
      const hasEnclosing = Object.keys(enclosing).length > 0;
      const enclosingKey = hasEnclosing ? schemaIdentityKey(enclosing) : "";
      let best = Infinity;
      let maxChildRelDepth = 0;
      const unionCycleKeys = new Set<string>();
      const unionCycleObjects = new Set<object>();
      let unionDepthCapped = false;
      let anyBlockedRef = false;
      for (const variant of variants) {
        const variantRefs = collectVariantRefs(variant, root);
        for (const ref of variantRefs) usedRefs.add(ref);
        if (variantRefs.some(ref => blockedRefs.has(ref))) {
          anyBlockedRef = true;
          continue;
        }
        const targetMemoKey = isRecord(variant) && hasEnclosing
          ? `intersect:${enclosingKey}&${schemaIdentityKey(variant)}`
          : isRecord(variant)
            ? schemaIdentityKey(variant)
            : undefined;
        if (targetMemoKey !== undefined) {
          usedMemoKeys.add(targetMemoKey);
          if (nextMemoKeys.has(targetMemoKey)) {
            unionCycleKeys.add(targetMemoKey);
            continue;
          }
          const cachedTargetCond = lookupConditional(targetMemoKey, nextWalk, nextMemoKeys, depth + 1);
          if (cachedTargetCond) {
            for (const ref of cachedTargetCond.usedRefs) usedRefs.add(ref);
            for (const key of cachedTargetCond.usedMemoKeys) usedMemoKeys.add(key);
            for (const obj of cachedTargetCond.usedObjects) usedObjects.add(obj);
            for (const key of cachedTargetCond.cycleKeys) unionCycleKeys.add(key);
            for (const obj of cachedTargetCond.cycleObjects) unionCycleObjects.add(obj);
            if (cachedTargetCond.hitBlockedRef) anyBlockedRef = true;
            if (1 + cachedTargetCond.maxRelDepth > maxChildRelDepth) maxChildRelDepth = 1 + cachedTargetCond.maxRelDepth;
            if (cachedTargetCond.cost < best) best = cachedTargetCond.cost;
            if (best === 0) return finalize(0, new Set(), new Set(), false, cachedTargetCond.hitBlockedRef, maxChildRelDepth);
            continue;
          }
          const cachedUnblockedTarget = unblockedMemo.get(targetMemoKey);
          if (cachedUnblockedTarget && canReuseUnblocked(cachedUnblockedTarget, nextWalk, nextMemoKeys, depth + 1)) {
            for (const ref of cachedUnblockedTarget.usedRefs) usedRefs.add(ref);
            for (const key of cachedUnblockedTarget.usedMemoKeys) usedMemoKeys.add(key);
            for (const obj of cachedUnblockedTarget.usedObjects) usedObjects.add(obj);
            if (1 + cachedUnblockedTarget.maxRelDepth > maxChildRelDepth) maxChildRelDepth = 1 + cachedUnblockedTarget.maxRelDepth;
            if (cachedUnblockedTarget.cost < best) best = cachedUnblockedTarget.cost;
            if (best === 0) return finalize(0, new Set(), new Set(), false, false, maxChildRelDepth);
            continue;
          }
        }
        const target = isRecord(variant) && hasEnclosing
          ? intersectSchemas(enclosing, variant, root, 0, new Set(), intersectionMemo)
          : variant;
        const res = compute(target, nextWalk, depth + 1, nextMemoKeys, targetMemoKey);
        for (const ref of res.usedRefs) usedRefs.add(ref);
        for (const key of res.usedMemoKeys) usedMemoKeys.add(key);
        for (const obj of res.usedObjects) usedObjects.add(obj);
        for (const key of res.cycleKeys) unionCycleKeys.add(key);
        for (const obj of res.cycleObjects) unionCycleObjects.add(obj);
        if (res.depthCapped) unionDepthCapped = true;
        if (res.hitBlockedRef) anyBlockedRef = true;
        if (1 + res.maxRelDepth > maxChildRelDepth) maxChildRelDepth = 1 + res.maxRelDepth;
        if (res.cost < best) best = res.cost;
        if (best === 0) return finalize(0, new Set(), new Set(), false, res.hitBlockedRef, maxChildRelDepth);
      }
      return finalize(best, unionCycleKeys, unionCycleObjects, unionDepthCapped, anyBlockedRef, maxChildRelDepth);
    }

    const types = Array.isArray(schema.type)
      ? schema.type.filter((item): item is string => typeof item === "string")
      : typeof schema.type === "string"
        ? [schema.type]
        : isRecord(schema.properties)
          ? ["object"]
          : [];
    let bestTypeCost = Infinity;
    let maxChildRelDepth = 0;
    const typeCycleKeys = new Set<string>();
    const typeCycleObjects = new Set<object>();
    let typeDepthCapped = false;
    let anyBlockedRef = false;
    for (const type of types) {
      if (type === "null" || type === "boolean" || type === "integer" || type === "number" || type === "string") {
        return finalize(0, new Set(), new Set(), false, false, 0);
      }
      if (type === "array") {
        const minItems = typeof schema.minItems === "number" ? Math.max(0, schema.minItems) : 0;
        if (minItems === 0) {
          if (1 < bestTypeCost) bestTypeCost = 1;
        } else {
          const res = compute(schema.items, nextWalk, depth + 1, nextMemoKeys);
          for (const ref of res.usedRefs) usedRefs.add(ref);
          for (const key of res.usedMemoKeys) usedMemoKeys.add(key);
          for (const obj of res.usedObjects) usedObjects.add(obj);
          for (const key of res.cycleKeys) typeCycleKeys.add(key);
          for (const obj of res.cycleObjects) typeCycleObjects.add(obj);
          if (res.depthCapped) typeDepthCapped = true;
          if (res.hitBlockedRef) anyBlockedRef = true;
          if (1 + res.maxRelDepth > maxChildRelDepth) maxChildRelDepth = 1 + res.maxRelDepth;
          const cost = 1 + res.cost;
          if (cost < bestTypeCost) bestTypeCost = cost;
        }
        continue;
      }
      if (type === "object") {
        const props = isRecord(schema.properties) ? schema.properties : {};
        const required = Array.isArray(schema.required)
          ? schema.required.filter((key): key is string => typeof key === "string")
          : [];
        if (required.length === 0) {
          bestTypeCost = Math.min(bestTypeCost, 1);
          continue;
        }
        let maxPropCost = 0;
        for (const key of required) {
          const res = compute(props[key], nextWalk, depth + 1, nextMemoKeys);
          for (const ref of res.usedRefs) usedRefs.add(ref);
          for (const key of res.usedMemoKeys) usedMemoKeys.add(key);
          for (const obj of res.usedObjects) usedObjects.add(obj);
          for (const cycleKey of res.cycleKeys) typeCycleKeys.add(cycleKey);
          for (const obj of res.cycleObjects) typeCycleObjects.add(obj);
          if (res.depthCapped) typeDepthCapped = true;
          if (res.hitBlockedRef) anyBlockedRef = true;
          if (1 + res.maxRelDepth > maxChildRelDepth) maxChildRelDepth = 1 + res.maxRelDepth;
          if (!Number.isFinite(res.cost)) {
            maxPropCost = Infinity;
            break;
          }
          if (res.cost > maxPropCost) maxPropCost = res.cost;
        }
        const cost = Number.isFinite(maxPropCost) ? 1 + maxPropCost : Infinity;
        if (cost < bestTypeCost) bestTypeCost = cost;
      }
    }
    return finalize(bestTypeCost, typeCycleKeys, typeCycleObjects, typeDepthCapped, anyBlockedRef, maxChildRelDepth);
  };

  return compute(rawSchema, new Set(), 0, new Set(), initialMemoKey).cost;
}

function isPassLikeVariant(schema: JsonSchema, root: unknown): boolean {
  const resolved = derefSchema(schema, root);
  if (!resolved) return false;
  const props = isRecord(resolved.properties) ? resolved.properties : null;
  if (!props) return false;
  for (const rawField of Object.values(props)) {
    const field = derefSchema(rawField, root);
    if (!field) continue;
    const compatible = compatibleEnumValues(field, root);
    const text = typeof field.const === "string" && matchesJsonSchemaType(field.const, field.type)
      ? field.const
      : compatible && typeof compatible[0] === "string"
        ? compatible[0]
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
  depth = 0,
): { found: true; value: unknown } | { found: false } {
  if (depth > 8) return { found: false };
  let schema = derefSchema(itemSchema, root);
  if (!schema) return { found: false };
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const { allOf, ...rawEnclosing } = schema;
    let merged: JsonSchema = stripSchemaMetadata(rawEnclosing);
    for (const part of allOf) {
      const resolvedPart = derefSchema(part, root);
      if (resolvedPart) {
        merged = Object.keys(merged).length > 0 ? intersectSchemas(merged, resolvedPart, root) : resolvedPart;
      }
    }
    schema = merged;
  }
  if ("const" in schema) {
    const { const: constVal, ...rest } = schema;
    if (!matchesEnclosingSchema(constVal, rest, root)) return { found: false };
    return seen.has(canonicalDigest(constVal)) ? { found: false } : { found: true, value: constVal };
  }
  if (Array.isArray(schema.enum)) {
    const candidates = compatibleEnumValues(schema, root) ?? [];
    for (const candidate of candidates) {
      if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
    }
    return { found: false };
  }
  const variants = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (variants && variants.length > 0) {
    const { oneOf: _oneOf, anyOf: _anyOf, ...rawEnclosing } = schema;
    const enclosing = stripSchemaMetadata(rawEnclosing);
    const hasEnclosing = Object.keys(enclosing).length > 0;
    for (const variant of variants) {
      const target = isRecord(variant) && hasEnclosing ? intersectSchemas(enclosing, variant, root) : variant;
      const result = synthesizeDeterministicDistinctCandidate(target, seen, root, depth + 1);
      if (result.found) return result;
    }
    return { found: false };
  }

  const types = Array.isArray(schema.type)
    ? schema.type.filter((item): item is string => typeof item === "string")
    : typeof schema.type === "string"
      ? [schema.type]
      : isRecord(schema.properties)
        ? ["object"]
        : [];

  for (const type of types) {
    if (type === "null") {
      if (!seen.has(canonicalDigest(null))) return { found: true, value: null };
      continue;
    }
    if (type === "boolean") {
      for (const candidate of [false, true]) {
        if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
      }
      continue;
    }
    if (type === "string") {
      if (schema.pattern === "^sha256:[0-9a-f]{64}$") {
        for (let i = 0; i < seen.size + 16; i++) {
          const candidate = `sha256:${i.toString(16).padStart(64, "0")}`;
          if (!seen.has(canonicalDigest(candidate))) return { found: true, value: candidate };
        }
        continue;
      }
      if (typeof schema.pattern === "string") {
        continue;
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
      continue;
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
          if (resolvedStep === null || resolvedStep <= 0) continue;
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
      continue;
    }
    if (type === "object") {
      const props = isRecord(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required)
        ? schema.required.filter((key): key is string => typeof key === "string")
        : [];
      const requiredSet = new Set(required);
      const base: Record<string, unknown> = {};
      const zeroRng = () => 0;
      for (const key of required) {
        if (Object.hasOwn(props, key)) {
          base[key] = synthesizeFromSchema(props[key], "min_boundary", zeroRng, depth + 1, root);
        }
      }
      if (!seen.has(canonicalDigest(base))) {
        return { found: true, value: base };
      }
      const propKeys = [...required.filter(key => Object.hasOwn(props, key)), ...Object.keys(props).filter(key => !requiredSet.has(key))];
      for (const key of propKeys) {
        const propSchema = props[key];
        const triedPropValues = new Set<string>();
        if (Object.hasOwn(base, key)) {
          triedPropValues.add(canonicalDigest(base[key]));
        }
        const scanBudget = seen.size + 16;
        for (let attempt = 0; attempt < scanBudget; attempt++) {
          const nextProp = synthesizeDeterministicDistinctCandidate(propSchema, triedPropValues, root, depth + 1);
          if (!nextProp.found) break;
          triedPropValues.add(canonicalDigest(nextProp.value));
          const candidate = { ...base, [key]: nextProp.value };
          if (!seen.has(canonicalDigest(candidate))) {
            return { found: true, value: candidate };
          }
        }
      }
      continue;
    }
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
  activeRefs: ReadonlyMap<string, number> = new Map(),
  unblockedCostMemo: Map<string, UnblockedTerminationEntry> = new Map(),
): unknown {
  if (depth > MAX_SCHEMA_SYNTHESIS_DEPTH) return null;
  const resolved = derefSchemaWithRefs(rawSchema, root);
  if (!resolved) return null;
  const schema = resolved.schema;

  let nextActiveRefs = activeRefs;
  if (resolved.refs.length > 0) {
    const updated = new Map(activeRefs);
    for (const ref of resolved.refs) {
      updated.set(ref, (updated.get(ref) ?? 0) + 1);
    }
    nextActiveRefs = updated;
  }
  const maxRefUnroll = strategy === "min_boundary" || strategy === "all_pass" ? 1 : 2;
  const blockedRefs = new Set<string>();
  for (const [ref, count] of nextActiveRefs) {
    if (count >= maxRefUnroll) blockedRefs.add(ref);
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const { allOf, ...rawEnclosing } = schema;
    let merged: JsonSchema = stripSchemaMetadata(rawEnclosing);
    const seenAllOfRefs = new Set<string>();
    const allOfMemo = new Map<string, JsonSchema>();
    for (const part of allOf) {
      if (!isRecord(part)) continue;
      for (const ref of collectImmediateRefs(part)) {
        seenAllOfRefs.add(ref);
      }
      merged = Object.keys(merged).length > 0 ? intersectSchemas(merged, part, root, 0, new Set(), allOfMemo) : part;
    }
    // Preserve ref counts for any sibling allOf refs that intersectSchemas stripped when merging.
    const mergedImmediateRefs = new Set(collectImmediateRefs(merged));
    let allOfRefs = nextActiveRefs;
    const strippedRefs = [...seenAllOfRefs].filter(ref => !mergedImmediateRefs.has(ref));
    if (strippedRefs.length > 0) {
      const updated = new Map(allOfRefs);
      for (const ref of strippedRefs) {
        updated.set(ref, (updated.get(ref) ?? 0) + 1);
      }
      allOfRefs = updated;
    }
    return synthesizeFromSchema(merged, strategy, rng, depth + 1, root, allOfRefs, unblockedCostMemo);
  }
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) {
    const candidates = compatibleEnumValues(schema, root) ?? [];
    if (candidates.length === 0) return null;
    if (strategy === "all_pass") {
      const passOption = candidates.find(
        item => typeof item === "string" && /^(pass|skip|wait|fold|decline|noop|done|end)$/i.test(item),
      );
      if (passOption !== undefined) return passOption;
      return candidates[0];
    }
    if (strategy === "min_boundary") return candidates[0];
    if (strategy === "max_boundary") return candidates[candidates.length - 1];
    return candidates[Math.floor(rng() * candidates.length)];
  }
  const variants = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (variants && variants.length > 0) {
    const { oneOf: _oneOf, anyOf: _anyOf, ...rawEnclosing } = schema;
    const enclosing = stripSchemaMetadata(rawEnclosing);
    const hasEnclosing = Object.keys(enclosing).length > 0;
    const enclosingKey = hasEnclosing ? schemaIdentityKey(enclosing) : "";
    const variantMemoKey = (variant: unknown): string | undefined => {
      if (!isRecord(variant)) return undefined;
      return hasEnclosing
        ? `intersect:${enclosingKey}&${schemaIdentityKey(variant)}`
        : schemaIdentityKey(variant);
    };
    const resolveVariantTarget = (variant: unknown) => {
      const variantRefs = collectVariantRefs(variant, root);
      const target = isRecord(variant) && hasEnclosing
        ? intersectSchemas(enclosing, variant, root)
        : variant;
      return { target, variantRefs };
    };
    const synthesizeVariant = (variant: unknown) => {
      const { target, variantRefs } = resolveVariantTarget(variant);
      // Preserve variant $ref tracking when intersecting with enclosing constraints stripped $ref.
      let variantActiveRefs = nextActiveRefs;
      if (hasEnclosing && variantRefs.length > 0) {
        const targetRefs = new Set(collectVariantRefs(target, root));
        const strippedRefs = variantRefs.filter(ref => !targetRefs.has(ref));
        if (strippedRefs.length > 0) {
          const updated = new Map(nextActiveRefs);
          for (const ref of strippedRefs) {
            updated.set(ref, (updated.get(ref) ?? 0) + 1);
          }
          variantActiveRefs = updated;
        }
      }
      return synthesizeFromSchema(target, strategy, rng, depth + 1, root, variantActiveRefs, unblockedCostMemo);
    };

    const pickStrategyVariant = (list: readonly unknown[]) => {
      const objectVariants = list.filter(isRecord);
      if (strategy === "all_pass") {
        const passVariant = objectVariants.find(variant => isPassLikeVariant(variant, root));
        if (passVariant) return passVariant;
        return list[0];
      }
      if (strategy === "min_boundary") return list[0];
      if (strategy === "max_boundary") return list[list.length - 1];
      return list[Math.floor(rng() * list.length)];
    };

    const scoringMemo = new Map<string, number>();
    const scoreVariant = (variant: unknown): number => {
      const variantRefs = collectVariantRefs(variant, root);
      if (variantRefs.some(ref => blockedRefs.has(ref))) return Infinity;
      const key = variantMemoKey(variant);
      if (key !== undefined) {
        const cachedUnblocked = unblockedCostMemo.get(key);
        if (cachedUnblocked && isDisjointFromBlocked(cachedUnblocked.usedRefs, blockedRefs)) {
          return cachedUnblocked.cost;
        }
        const cachedLocal = scoringMemo.get(key);
        if (cachedLocal !== undefined) return cachedLocal;
      }
      const { target } = resolveVariantTarget(variant);
      return schemaTerminationCost(target, root, blockedRefs, scoringMemo, unblockedCostMemo, key);
    };

    let candidateVariants = variants;
    if (blockedRefs.size > 0) {
      const scored = variants.map(variant => ({
        variant,
        cost: scoreVariant(variant),
      }));
      const terminating = scored.filter(item => Number.isFinite(item.cost));
      if (terminating.length > 0 && terminating.length < variants.length) {
        if (strategy === "min_boundary" || strategy === "all_pass") {
          terminating.sort((a, b) => a.cost - b.cost);
          return synthesizeVariant(terminating[0]!.variant);
        }
        candidateVariants = terminating.map(item => item.variant);
      }
    } else if (hasEnclosing) {
      // Avoid scoring unselected branches when the strategy's preferred branch is already compatible.
      const preferred = pickStrategyVariant(variants);
      if (Number.isFinite(scoreVariant(preferred))) {
        return synthesizeVariant(preferred);
      }
      const compatible = variants
        .filter(variant => variant !== preferred)
        .map(variant => ({ variant, cost: scoreVariant(variant) }))
        .filter(item => Number.isFinite(item.cost));
      if (compatible.length > 0) {
        if (strategy === "min_boundary" || strategy === "all_pass") {
          compatible.sort((a, b) => a.cost - b.cost);
          return synthesizeVariant(compatible[0]!.variant);
        }
        candidateVariants = compatible.map(item => item.variant);
      }
    }

    return synthesizeVariant(pickStrategyVariant(candidateVariants));
  }
  let type: unknown = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (Array.isArray(schema.type)) {
    const validTypes = schema.type.filter((item): item is string => typeof item === "string");
    let candidateTypes = validTypes;
    if (validTypes.length > 1 && (blockedRefs.size > 0 || validTypes.includes("object") || validTypes.includes("array"))) {
      const scored = validTypes.map(candidateType => ({
        candidateType,
        cost: schemaTerminationCost({ ...schema, type: candidateType }, root, blockedRefs, new Map(), unblockedCostMemo),
      }));
      const terminating = scored.filter(item => Number.isFinite(item.cost));
      // Prune types that are provably unsatisfiable or cycle through a blocked reference.
      if (terminating.length > 0 && terminating.length < validTypes.length) {
        candidateTypes = terminating.map(item => item.candidateType);
      }
    }
    if (candidateTypes.length > 0) {
      if (strategy === "random") {
        type = candidateTypes[Math.floor(rng() * candidateTypes.length)];
      } else if (strategy === "max_boundary") {
        type = candidateTypes[candidateTypes.length - 1];
      } else {
        type = candidateTypes[0];
      }
    }
  }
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
    const shouldTerminateArray =
      blockedRefs.size > 0
      && minItems === 0
      && !Number.isFinite(schemaTerminationCost(schema.items, root, blockedRefs, new Map(), unblockedCostMemo));
    const count = shouldTerminateArray
      ? 0
      : strategy === "min_boundary" || strategy === "all_pass"
        ? minItems
        : strategy === "max_boundary"
          ? maxItems
          : minItems + Math.floor(rng() * (maxItems - minItems + 1));
    const unique = schema.uniqueItems === true;
    const items: unknown[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < count; i++) {
      let candidate = synthesizeFromSchema(schema.items, strategy, rng, depth + 1, root, nextActiveRefs, unblockedCostMemo);
      if (unique) {
        let tries = 0;
        while (seen.has(canonicalDigest(candidate)) && tries < 32) {
          candidate = synthesizeFromSchema(schema.items, "random", rng, depth + 1, root, nextActiveRefs, unblockedCostMemo);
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
      const includeOptional =
        strategy === "max_boundary"
        && (blockedRefs.size === 0 || Number.isFinite(schemaTerminationCost(propSchema, root, blockedRefs, new Map(), unblockedCostMemo)));
      if (required.has(key) || includeOptional) {
        result[key] = synthesizeFromSchema(propSchema, strategy, rng, depth + 1, root, nextActiveRefs, unblockedCostMemo);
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
type NextCommunication = CommunicationPhase | MinglePhase;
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
    const phaseIds = new Set<string>();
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

        if (nextResult.kind === "communication" || nextResult.kind === "mingle") {
          consecutiveAutomatic = 0;
          const policy = policyById.get(nextResult.policyId);
          if (!policy) {
            throw new Error(`Undeclared communication policy "${nextResult.policyId}" requested at step ${steps}`);
          }
          if (nextResult.kind === "mingle") assertMinglePhaseMatchesPolicy(nextResult, policy, roster);
          else assertCommunicationPhaseMatchesPolicy(nextResult, policy, roster);
          if (phaseIds.has(nextResult.phaseId)) throw new Error(`Repeated communication phase "${nextResult.phaseId}"`);
          phaseIds.add(nextResult.phaseId);
          const used = (policyCounts.get(nextResult.policyId) ?? 0) + 1;
          policyCounts.set(nextResult.policyId, used);
          if (used > policy.maxOccurrences) {
            throw new Error(`Communication policy "${nextResult.policyId}" exceeded maxOccurrences (${used}/${policy.maxOccurrences})`);
          }
          // A contingent discussion may first appear on a later rollout.
          if (!summary.capturedStates.some(item => item.kind === "conversation")) {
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
