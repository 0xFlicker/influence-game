import Ajv, { type ValidateFunction } from "ajv";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";

export type Digest = `sha256:${string}`;
export const canonicalDigest = hashCanonicalJson;
export const digestSchema = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
export const idSchema = { type: "string", minLength: 1 };
export const objectSchema = (properties: Record<string, object>, optional: string[] = []): object => ({
  type: "object", properties, additionalProperties: false,
  required: Object.keys(properties).filter(key => !optional.includes(key)),
});
const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true, inlineRefs: false });
const validators = new WeakMap<object, ValidateFunction>();

/** Dynamic action and tool schemas are inserted into larger provider schemas. */
export function parsePackageSchema(text: string, options?: { requireAllFields: boolean }): object {
  const schema: object = JSON.parse(text, (key, value) => {
    if (key === "$ref" || key === "$id") throw new Error("Dynamic decision and tool schemas must use inline definitions");
    return value;
  });
  try {
    assertConcreteSchema(schema, options);
    return schema;
  } finally {
    // A fresh parsed object on each checkpoint read would outlive the game in Ajv's identity cache.
    if (schema && typeof schema === "object") ajv.removeSchema(schema);
  }
}

/** Schemas are package data, not an escape hatch to unconstrained JSON. */
export function assertConcreteSchema(schema: object, options?: { requireAllFields: boolean }): void {
  if (new TextEncoder().encode(JSON.stringify(schema)).byteLength > 512 * 1024) throw new Error("Schema definition exceeds the supported complexity limit");
  const supported = new Set(["$ref", "$defs", "definitions", "type", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "uniqueItems", "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "const", "enum", "anyOf", "oneOf", "allOf", "description", "title", "pattern"]);
  const visited = new WeakSet<object>();
  const active = new WeakMap<object, number>();
  let nodes = 0;
  const referenceTarget = (reference: string): unknown => {
    if (!reference.startsWith("#/")) throw new Error("External schema reference");
    let target: unknown = schema;
    for (const part of decodeURIComponent(reference.slice(2)).split("/")) {
      if (/~(?![01])/.test(part)) throw new Error("Invalid schema JSON pointer");
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) throw new Error("Missing schema reference target");
      target = (target as Record<string, unknown>)[key];
    }
    return target;
  };
  const walk = (value: unknown, path: string, depth = 0, nesting = 0): void => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid schema at ${path}`);
    if (visited.has(value)) return;
    if (++nodes > 8192 || nesting > 64) throw new Error("Schema definition exceeds the supported complexity limit");
    const activeDepth = active.get(value);
    if (activeDepth !== undefined) {
      if (depth <= activeDepth) throw new Error(`Schema reference cycle has no structural constraint at ${path}`);
      return; // A recursive object/array consumes an input level before revisiting its schema.
    }
    active.set(value, depth);
    const s = value as Record<string, unknown>;
    for (const key of Object.keys(s)) if (!supported.has(key)) throw new Error(`Unsupported schema keyword ${key}`);
    if (s.pattern !== undefined && s.pattern !== digestSchema.pattern) throw new Error("Candidate schema patterns must use the fixed SHA-256 digest pattern");
    if (Array.isArray(s.enum) && s.enum.length > 4096) throw new Error("Schema enum exceeds the supported complexity limit");
    if (typeof s.$ref === "string") {
      walk(referenceTarget(s.$ref), `${path}.$ref`, depth, nesting + 1);
    }
    const alternatives = [s.anyOf, s.oneOf, s.allOf].filter(Array.isArray);
    if (!s.$ref && !s.type && !Object.hasOwn(s, "const") && !s.enum && alternatives.length === 0) throw new Error(`Unconstrained schema at ${path}`);
    if (s.type === "object" || Array.isArray(s.type) && s.type.includes("object")) {
      if (s.additionalProperties !== false) throw new Error(`Object schema must be closed at ${path}`);
      if (!s.properties || typeof s.properties !== "object" || Array.isArray(s.properties)) throw new Error(`Missing properties at ${path}`);
      if (Object.keys(s.properties).length > 256) throw new Error("Schema properties exceed the supported complexity limit");
      if (options?.requireAllFields) {
        const required = new Set(Array.isArray(s.required) ? s.required : []);
        const keys = Object.keys(s.properties);
        if (required.size !== keys.length || keys.some(key => !required.has(key))) throw new Error(`All fields must be required at ${path}`);
      }
      for (const [key, child] of Object.entries(s.properties)) walk(child, `${path}.${key}`, depth + 1, nesting + 1);
    }
    if (s.type === "array" || Array.isArray(s.type) && s.type.includes("array")) walk(s.items, `${path}[]`, depth + 1, nesting + 1);
    for (const group of alternatives) for (const child of group) walk(child, path, depth, nesting + 1);
    if (s.$defs && typeof s.$defs === "object") for (const [key, child] of Object.entries(s.$defs)) walk(child, `${path}.$defs.${key}`, depth, nesting + 1);
    if (s.definitions && typeof s.definitions === "object") for (const [key, child] of Object.entries(s.definitions)) walk(child, `${path}.definitions.${key}`, depth, nesting + 1);
    active.delete(value); visited.add(value);
  };
  walk(schema, "$");
  ajv.compile(schema);
}

export function validateValue<T>(schema: object, value: unknown, label = "value"): T {
  let validator = validators.get(schema);
  if (!validator) { validator = ajv.compile(schema); validators.set(schema, validator); }
  if (!validator(value)) throw new Error(`Invalid ${label}: ${ajv.errorsText(validator.errors)}`);
  // Validation is the only generic decoding boundary; callers supply the exact schema.
  return value as T;
}
