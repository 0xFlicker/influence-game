import { canonicalDigest, objectSchema, validateValue, type Digest } from "@influence/engine/competitions/schemas";
import { operations, type Operation } from "@influence/engine/competitions/protocol";

const id = { type: "string", minLength: 1, maxLength: 200 };
const json = { type: "string", minLength: 1 };
const path = { type: "array", maxItems: 16, items: id };
const source = objectSchema({ step: id, path });
const binding = objectSchema({ targetPath: { ...path, minItems: 1 }, sources: { type: "array", minItems: 1, maxItems: 16, items: source }, combine: { enum: ["value", "concat"] } });
const assertion = { oneOf: [objectSchema({ kind: { const: "equals" }, path, valueJson: json }), objectSchema({ kind: { const: "absent" }, path })] };
const expectation = { oneOf: [
  objectSchema({ kind: { const: "output" }, assertions: { type: "array", minItems: 1, maxItems: 16, items: assertion } }),
  objectSchema({ kind: { const: "error" }, code: { enum: ["invalid_action", "invalid_query"] } }),
] };
const step = objectSchema({ id, operation: { enum: operations }, inputJson: json, bindings: { type: "array", maxItems: 16, items: binding }, expect: expectation });
export const qualificationFixturesSchema = { type: "array", minItems: 4, maxItems: 16, items: objectSchema({
  id, ruleIds: { type: "array", minItems: 1, maxItems: 32, uniqueItems: true, items: id }, steps: { type: "array", minItems: 1, maxItems: 20, items: step },
}) };

export type FixtureAssertion = { kind: "equals"; path: string[]; valueJson: string } | { kind: "absent"; path: string[] };
export interface FixtureBinding { targetPath: string[]; sources: { step: string; path: string[] }[]; combine: "value" | "concat" }
export interface FixtureStep {
  id: string;
  operation: Operation;
  inputJson: string;
  bindings: FixtureBinding[];
  expect: { kind: "output"; assertions: FixtureAssertion[] } | { kind: "error"; code: "invalid_action" | "invalid_query" };
}
export interface CompetitionFixture { id: string; ruleIds: string[]; steps: FixtureStep[] }
export interface CompetitionFixtureProfile { version: 1; designDigest: Digest; fixtures: CompetitionFixture[]; digest: Digest }

export function parseFixtureObject(source: string, label: string): Record<string, unknown> {
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} requires one JSON object`);
  return value as Record<string, unknown>;
}

/** Only fill an omitted own property inside a literal fixture input object. */
export function setFixtureInput(input: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let owner = input;
  for (const key of path.slice(0, -1)) {
    const child = Object.hasOwn(owner, key) ? owner[key] : null;
    if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error("Fixture input binding needs a literal parent object");
    owner = child as Record<string, unknown>;
  }
  const name = path.at(-1);
  if (!name || Object.hasOwn(owner, name)) throw new Error("Fixture input binding overwrites literal or bound data");
  Object.defineProperty(owner, name, { value, enumerable: true, configurable: true, writable: true });
}

/** Expected values come from the independent test author before candidate code exists. */
export function freezeCompetitionFixtures(value: unknown, ruleIds: string[], designDigest: Digest): CompetitionFixtureProfile {
  const fixtures = validateValue<CompetitionFixture[]>(qualificationFixturesSchema, value, "competition fixtures");
  if (new Set(fixtures.map(fixture => fixture.id)).size !== fixtures.length) throw new Error("Duplicate competition fixture identity");
  const covered = new Set(fixtures.flatMap(fixture => fixture.ruleIds));
  if (covered.size !== ruleIds.length || ruleIds.some(id => !covered.has(id))) throw new Error("Independent fixtures must cover every frozen rule");
  const coverage = new Set<string>();
  for (const fixture of fixtures) {
    const prior = new Map<string, FixtureStep>();
    for (const step of fixture.steps) {
      const body = parseFixtureObject(step.inputJson, "Fixture step input");
      if (prior.has(step.id)) throw new Error(`Duplicate step ${step.id} in fixture ${fixture.id}`);
      if (step.operation === "initialize" && (Object.keys(body).length !== 1 || typeof body.seed !== "string" || !body.seed || step.bindings.length)) {
        throw new Error("Initialize fixtures provide only a seed. The host freezes the roster, commission and config.");
      }
      if (step.operation === "compose_context" && body.kind !== "context" && body.kind !== "lookup") {
        throw new Error("Context fixtures can request a prompt or a lookup only. Supply test actions directly to propose.");
      }
      for (const binding of step.bindings) {
        setFixtureInput(body, binding.targetPath, null);
        if (binding.combine === "value" && binding.sources.length !== 1) throw new Error("A fixture value binding needs one source");
        for (const from of binding.sources) {
          if (prior.get(from.step)?.expect.kind !== "output") throw new Error("A fixture binding must reference an earlier successful step");
        }
      }
      if (step.expect.kind === "output") for (const assertion of step.expect.assertions) {
        if (assertion.kind === "equals") canonicalDigest(JSON.parse(assertion.valueJson));
        if (assertion.kind === "absent" && !assertion.path.length) throw new Error("A fixture cannot require the operation output itself to be absent");
      }
      if (step.operation === "result" && step.expect.kind === "output" && !step.expect.assertions.some(assertion =>
        assertion.kind === "equals" && (assertion.path.length === 0 || assertion.path.length === 1 && assertion.path[0] === "orderedPlayerIds")
      )) throw new Error("Result fixtures must check the entire orderedPlayerIds array");
      prior.set(step.id, step);
      coverage.add(`${step.operation}:${step.expect.kind}`);
    }
  }
  for (const required of ["initialize:output", "next:output", "propose:output", "propose:error", "observe:output", "replay:output", "result:output"]) {
    if (!coverage.has(required)) throw new Error(`Independent fixtures are missing ${required} coverage`);
  }
  const body = { version: 1 as const, designDigest, fixtures: structuredClone(fixtures) };
  return { ...body, digest: canonicalDigest(body) };
}
