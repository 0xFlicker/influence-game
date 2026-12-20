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

const MAX_SCHEMA_SYNTHESIS_DEPTH = 128;
const MAX_INTERSECT_DEPTH = 64;

function stripSchemaMetadata(schema: JsonSchema): JsonSchema {
  const { description: _desc, title: _title, $defs: _defs, definitions: _definitions, ...constraints } = schema;
  return constraints;
}

let nextSchemaObjectId = 1;
const schemaObjectIds = new WeakMap<object, number>();

function schemaIdentityKey(schema: JsonSchema): string {
  const constraints = stripSchemaMetadata(schema);
  if (typeof constraints.$ref === "string") {
    const { $ref: ref, ...siblings } = constraints;
    return Object.keys(siblings).length === 0
      ? `ref:${ref}`
      : `ref:${ref}:${canonicalDigest(siblings)}`;
  }
  const keys = Object.keys(constraints);
  if (
    keys.length <= 8
    && !("properties" in constraints)
    && !("items" in constraints)
    && !("anyOf" in constraints)
    && !("oneOf" in constraints)
    && !("allOf" in constraints)
  ) {
    return `leaf:${canonicalDigest(constraints)}`;
  }
  let id = schemaObjectIds.get(schema);
  if (id === undefined) {
    id = nextSchemaObjectId++;
    schemaObjectIds.set(schema, id);
  }
  return `obj:${id}`;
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

function buildValidationSchema(enclosing: JsonSchema, root: unknown): JsonSchema {
  const cleaned = stripSchemaMetadata(enclosing);
  const schemaToValidate: JsonSchema = { ...cleaned };
  if (isRecord(root)) {
    if (isRecord(root.$defs) && !("$defs" in schemaToValidate)) {
      schemaToValidate.$defs = root.$defs;
    }
    if (isRecord(root.definitions) && !("definitions" in schemaToValidate)) {
      schemaToValidate.definitions = root.definitions;
    }
  }
  return schemaToValidate;
}

function matchesEnclosingSchema(value: unknown, enclosing: JsonSchema, root: unknown, preparedSchema?: JsonSchema): boolean {
  if (!matchesJsonSchemaType(value, enclosing.type)) return false;
  const schemaToValidate = preparedSchema ?? buildValidationSchema(enclosing, root);
  try {
    validateValue(schemaToValidate, value);
    return true;
  } catch {
    return false;
  }
}

function compatibleEnumValues(schema: JsonSchema, root: unknown): unknown[] | null {
  if (!Array.isArray(schema.enum)) return null;
  const { enum: _enum, ...enclosing } = schema;
  const preparedSchema = buildValidationSchema(enclosing, root);
  return schema.enum.filter(item => matchesEnclosingSchema(item, enclosing, root, preparedSchema));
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

  if (isRecord(a.properties) || isRecord(b.properties)) {
    const aProps = isRecord(a.properties) ? a.properties : {};
    const bProps = isRecord(b.properties) ? b.properties : {};
    const props: Record<string, unknown> = { ...aProps };
    for (const [key, value] of Object.entries(bProps)) {
      const existing = props[key];
      props[key] = isRecord(existing) && isRecord(value)
        ? absorb(intersectSchemasTracked(existing, value, root, depth + 1, nextPairs, memo))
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

  if (Array.isArray(merged.enum)) {
    merged.enum = compatibleEnumValues(merged, root) ?? [];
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
  cycleRefs: Set<string>;
  cycleObjects: Set<object>;
  depthCapped: boolean;
  hitBlockedRef: boolean;
  usedRefs: Set<string>;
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
  const compute = (
    node: unknown,
    activeWalk: ReadonlySet<object>,
    depth: number,
    activeRefVisits: ReadonlyMap<string, number>,
    explicitMemoKey?: string,
  ): TerminationStepResult => {
    if (depth > MAX_SCHEMA_SYNTHESIS_DEPTH || !isRecord(node)) {
      return {
        cost: Infinity,
        cycleRefs: new Set(),
        cycleObjects: new Set(),
        depthCapped: depth > MAX_SCHEMA_SYNTHESIS_DEPTH,
        hitBlockedRef: false,
        usedRefs: new Set(),
      };
    }
    const memoKey = explicitMemoKey ?? schemaIdentityKey(node);
    const cached = memo.get(memoKey);
    if (cached !== undefined) {
      return {
        cost: cached,
        cycleRefs: new Set(),
        cycleObjects: new Set(),
        depthCapped: false,
        hitBlockedRef: false,
        usedRefs: new Set(),
      };
    }
    const cachedUnblocked = unblockedMemo.get(memoKey);
    if (cachedUnblocked && isDisjointFromBlocked(cachedUnblocked.usedRefs, blockedRefs)) {
      memo.set(memoKey, cachedUnblocked.cost);
      return {
        cost: cachedUnblocked.cost,
        cycleRefs: new Set(),
        cycleObjects: new Set(),
        depthCapped: false,
        hitBlockedRef: false,
        usedRefs: new Set(cachedUnblocked.usedRefs),
      };
    }
    const usedRefs = new Set<string>();
    for (const ref of collectImmediateRefs(node)) {
      usedRefs.add(ref);
      if (blockedRefs.has(ref)) {
        return { cost: Infinity, cycleRefs: new Set(), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: true, usedRefs };
      }
      if ((activeRefVisits.get(ref) ?? 0) >= 2) {
        return { cost: Infinity, cycleRefs: new Set([ref]), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: false, usedRefs };
      }
    }
    const resolved = derefSchemaWithRefs(node, root, 0, new Set(), intersectionMemo);
    if (!resolved) {
      return { cost: Infinity, cycleRefs: new Set(), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: false, usedRefs };
    }
    for (const ref of resolved.refs) {
      usedRefs.add(ref);
      if (blockedRefs.has(ref)) {
        return { cost: Infinity, cycleRefs: new Set(), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: true, usedRefs };
      }
      if ((activeRefVisits.get(ref) ?? 0) >= 2) {
        return { cost: Infinity, cycleRefs: new Set([ref]), cycleObjects: new Set(), depthCapped: false, hitBlockedRef: false, usedRefs };
      }
    }
    const schema = resolved.schema;
    if (activeWalk.has(schema)) {
      return { cost: Infinity, cycleRefs: new Set(), cycleObjects: new Set([schema]), depthCapped: false, hitBlockedRef: false, usedRefs };
    }

    const nextWalk = new Set(activeWalk);
    nextWalk.add(schema);
    let nextRefVisits = activeRefVisits;
    if (resolved.refs.length > 0) {
      const updated = new Map(activeRefVisits);
      for (const ref of resolved.refs) {
        updated.set(ref, (updated.get(ref) ?? 0) + 1);
      }
      nextRefVisits = updated;
    }

    // Track ONLY cycle dependencies that escape into an ancestor frame (already open in activeWalk /
    // activeRefVisits BEFORE entering `node`). Strictly self-contained cycles inside `node`'s subtree
    // are independent of all callers, so memoizing `cost` is exact even when a losing sibling recursed.
    const finalize = (
      cost: number,
      childCycleRefs: ReadonlySet<string>,
      childCycleObjects: ReadonlySet<object>,
      childDepthCapped: boolean,
      hitBlockedRef: boolean,
    ): TerminationStepResult => {
      const escapedRefs = new Set<string>();
      for (const ref of childCycleRefs) {
        if ((activeRefVisits.get(ref) ?? 0) > 0) escapedRefs.add(ref);
      }
      const escapedObjects = new Set<object>();
      for (const obj of childCycleObjects) {
        if (activeWalk.has(obj)) escapedObjects.add(obj);
      }
      if (escapedRefs.size === 0 && escapedObjects.size === 0 && !childDepthCapped) {
        memo.set(memoKey, cost);
        if (!hitBlockedRef) {
          unblockedMemo.set(memoKey, { cost, usedRefs });
        }
      }
      return {
        cost,
        cycleRefs: escapedRefs,
        cycleObjects: escapedObjects,
        depthCapped: childDepthCapped,
        hitBlockedRef,
        usedRefs,
      };
    };

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const { allOf, ...rawEnclosing } = schema;
      let merged: JsonSchema = stripSchemaMetadata(rawEnclosing);
      const seenAllOfRefs = new Set<string>();
      for (const part of allOf) {
        if (!isRecord(part)) return finalize(Infinity, new Set(), new Set(), false, false);
        const partRefs = collectVariantRefs(part, root);
        for (const ref of partRefs) {
          usedRefs.add(ref);
          if (blockedRefs.has(ref)) return finalize(Infinity, new Set(), new Set(), false, true);
          if ((nextRefVisits.get(ref) ?? 0) >= 2) {
            return finalize(Infinity, new Set([ref]), new Set(), false, false);
          }
          seenAllOfRefs.add(ref);
        }
        merged = Object.keys(merged).length > 0 ? intersectSchemas(merged, part, root, 0, new Set(), intersectionMemo) : part;
      }
      let allOfRefVisits = nextRefVisits;
      if (seenAllOfRefs.size > 0) {
        const updated = new Map(nextRefVisits);
        for (const ref of seenAllOfRefs) {
          updated.set(ref, (updated.get(ref) ?? 0) + 1);
        }
        allOfRefVisits = updated;
      }
      const res = compute(merged, nextWalk, depth + 1, allOfRefVisits);
      for (const ref of res.usedRefs) usedRefs.add(ref);
      return finalize(res.cost, res.cycleRefs, res.cycleObjects, res.depthCapped, res.hitBlockedRef);
    }
    if ("const" in schema) {
      const { const: constVal, ...rest } = schema;
      return finalize(matchesEnclosingSchema(constVal, rest, root) ? 0 : Infinity, new Set(), new Set(), false, false);
    }
    if (Array.isArray(schema.enum)) {
      const compatible = compatibleEnumValues(schema, root) ?? [];
      return finalize(compatible.length > 0 ? 0 : Infinity, new Set(), new Set(), false, false);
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
      const unionCycleRefs = new Set<string>();
      const unionCycleObjects = new Set<object>();
      let unionDepthCapped = false;
      let anyBlockedRef = false;
      for (const variant of variants) {
        const targetMemoKey = isRecord(variant) && hasEnclosing
          ? `intersect:${enclosingKey}&${schemaIdentityKey(variant)}`
          : isRecord(variant)
            ? schemaIdentityKey(variant)
            : undefined;
        if (targetMemoKey !== undefined) {
          const cachedUnblockedTarget = unblockedMemo.get(targetMemoKey);
          if (cachedUnblockedTarget && isDisjointFromBlocked(cachedUnblockedTarget.usedRefs, blockedRefs)) {
            memo.set(targetMemoKey, cachedUnblockedTarget.cost);
            for (const ref of cachedUnblockedTarget.usedRefs) usedRefs.add(ref);
            if (cachedUnblockedTarget.cost < best) best = cachedUnblockedTarget.cost;
            if (best === 0) return finalize(0, new Set(), new Set(), false, false);
            continue;
          }
          const cachedTarget = memo.get(targetMemoKey);
          if (cachedTarget !== undefined) {
            if (blockedRefs.size > 0) anyBlockedRef = true;
            if (cachedTarget < best) best = cachedTarget;
            if (best === 0) return finalize(0, new Set(), new Set(), false, anyBlockedRef);
            continue;
          }
        }
        const variantRefs = collectVariantRefs(variant, root);
        for (const ref of variantRefs) usedRefs.add(ref);
        if (variantRefs.some(ref => blockedRefs.has(ref))) {
          anyBlockedRef = true;
          continue;
        }
        const saturatedVariantRefs = variantRefs.filter(ref => (nextRefVisits.get(ref) ?? 0) >= 2);
        if (saturatedVariantRefs.length > 0) {
          for (const ref of saturatedVariantRefs) unionCycleRefs.add(ref);
          continue;
        }
        const target = isRecord(variant) && hasEnclosing
          ? intersectSchemas(enclosing, variant, root, 0, new Set(), intersectionMemo)
          : variant;
        let variantRefVisits = nextRefVisits;
        if (hasEnclosing && variantRefs.length > 0) {
          const targetRefs = new Set(collectVariantRefs(target, root));
          const strippedRefs = variantRefs.filter(ref => !targetRefs.has(ref));
          if (strippedRefs.length > 0) {
            const updated = new Map(nextRefVisits);
            for (const ref of strippedRefs) {
              updated.set(ref, (updated.get(ref) ?? 0) + 1);
            }
            variantRefVisits = updated;
          }
        }
        const res = compute(target, nextWalk, depth + 1, variantRefVisits, targetMemoKey);
        for (const ref of res.usedRefs) usedRefs.add(ref);
        for (const ref of res.cycleRefs) unionCycleRefs.add(ref);
        for (const obj of res.cycleObjects) unionCycleObjects.add(obj);
        if (res.depthCapped) unionDepthCapped = true;
        if (res.hitBlockedRef) anyBlockedRef = true;
        if (res.cost < best) best = res.cost;
        if (best === 0) return finalize(0, new Set(), new Set(), false, res.hitBlockedRef);
      }
      return finalize(best, unionCycleRefs, unionCycleObjects, unionDepthCapped, anyBlockedRef);
    }

    const types = Array.isArray(schema.type)
      ? schema.type.filter((item): item is string => typeof item === "string")
      : typeof schema.type === "string"
        ? [schema.type]
        : isRecord(schema.properties)
          ? ["object"]
          : [];
    let bestTypeCost = Infinity;
    const typeCycleRefs = new Set<string>();
    const typeCycleObjects = new Set<object>();
    let typeDepthCapped = false;
    let anyBlockedRef = false;
    for (const type of types) {
      if (type === "null" || type === "boolean" || type === "integer" || type === "number" || type === "string") {
        return finalize(0, new Set(), new Set(), false, false);
      }
      if (type === "array") {
        const minItems = typeof schema.minItems === "number" ? Math.max(0, schema.minItems) : 0;
        if (minItems === 0) {
          if (1 < bestTypeCost) bestTypeCost = 1;
        } else {
          const res = compute(schema.items, nextWalk, depth + 1, nextRefVisits);
          for (const ref of res.usedRefs) usedRefs.add(ref);
          for (const ref of res.cycleRefs) typeCycleRefs.add(ref);
          for (const obj of res.cycleObjects) typeCycleObjects.add(obj);
          if (res.depthCapped) typeDepthCapped = true;
          if (res.hitBlockedRef) anyBlockedRef = true;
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
          const res = compute(props[key], nextWalk, depth + 1, nextRefVisits);
          for (const ref of res.usedRefs) usedRefs.add(ref);
          for (const ref of res.cycleRefs) typeCycleRefs.add(ref);
          for (const obj of res.cycleObjects) typeCycleObjects.add(obj);
          if (res.depthCapped) typeDepthCapped = true;
          if (res.hitBlockedRef) anyBlockedRef = true;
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
    return finalize(bestTypeCost, typeCycleRefs, typeCycleObjects, typeDepthCapped, anyBlockedRef);
  };

  return compute(rawSchema, new Set(), 0, new Map(), initialMemoKey).cost;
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
      const key = variantMemoKey(variant);
      if (key !== undefined) {
        const cachedUnblocked = unblockedCostMemo.get(key);
        if (cachedUnblocked && isDisjointFromBlocked(cachedUnblocked.usedRefs, blockedRefs)) {
          return cachedUnblocked.cost;
        }
        const cachedLocal = scoringMemo.get(key);
        if (cachedLocal !== undefined) return cachedLocal;
      }
      const { target, variantRefs } = resolveVariantTarget(variant);
      if (variantRefs.some(ref => blockedRefs.has(ref))) return Infinity;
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
    if (blockedRefs.size > 0 && validTypes.length > 1) {
      const scored = validTypes.map(candidateType => ({
        candidateType,
        cost: schemaTerminationCost({ ...schema, type: candidateType }, root, blockedRefs, new Map(), unblockedCostMemo),
      }));
      const terminating = scored.filter(item => Number.isFinite(item.cost));
      // Only bias away from types that actually cycle through a blocked reference.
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
