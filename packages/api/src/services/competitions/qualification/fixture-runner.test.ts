import { expect, test } from "bun:test";
import { appendFile, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageOperations } from "@influence/engine/competitions/package-contract";
import type { BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import { CompetitionRuntimeError, makeRequest, operations, roleForOperation, type OperationContracts } from "@influence/engine/competitions/protocol";
import { canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { validateAuthoredConformance } from "../authoring/conformance";
import { fixtureAudit, fixtureDesign } from "../authoring/test-fixtures";
import { competitionFixtureBindings, CompetitionFixtureBatchFailure, runCompetitionFixtures, type FixtureCaseReceipt } from "./fixture-runner";
import { fixtureHarnessDigest } from "./harness-sources";

test("bundled qualification uses the same checker bytes as local play and loads lazily", async () => {
  const outdir = await mkdtemp(join(tmpdir(), "puzzler-checker-"));
  try {
    // Match Dockerfile.api and isolate the bundler from earlier browser builds in this test process.
    const entry = join(import.meta.dir, "harness-sources.ts");
    await Bun.$`${process.execPath} build ${entry} --target=bun --outdir ${outdir}`.quiet();
    const load = async (instance: string) => {
      const target = join(outdir, `harness-sources-${instance}.js`);
      await copyFile(join(outdir, "harness-sources.js"), target);
      return import(target) as Promise<typeof import("./harness-sources")>;
    };
    const checker = await load("gateway");
    expect(() => checker.fixtureHarnessDigest()).toThrow("fixtures.ts");
    for (const file of ["fixtures.ts", "fixture-runner.ts"]) {
      await copyFile(join(import.meta.dir, file), join(outdir, file));
    }
    expect(checker.fixtureHarnessDigest()).toBe(fixtureHarnessDigest());
    await appendFile(join(outdir, "fixture-runner.ts"), "\n// changed implementation");
    expect((await load("worker")).fixtureHarnessDigest()).not.toBe(fixtureHarnessDigest());
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});

const id = canonicalDigest("fixture");
const numeric = { type: "integer" };
const state = objectSchema({ tokens: numeric });
const roster = ["p1", "p2", "p3", "p4"];
const commission = { outcome: { kind: "ranking" as const }, consequence: { kind: "record_result" as const }, criteriaId: "tokens", tiePolicyId: "roster-order" };

async function game(options: { leak?: boolean; acceptForeignAction?: boolean; expectedKind?: string } = {}) {
  const runtime = packageOperations<{ tokenValue: number }, { tokens: number }, { tokens: number }, { kind: "take" }, never, { secret?: string }>({
    configSchema: objectSchema({ tokenValue: numeric }), stateSchema: state, eventSchema: state, actionSchema: objectSchema({ kind: { const: "take" } }),
    automaticSchema: { type: "null" }, observationSchema: objectSchema({ secret: { type: "string" } }, ["secret"]),
    implement: {
      initialize: input => { expect(input).toEqual({ seed: "test-seed", roster, commission, config: { tokenValue: 2 } }); return { state: { tokens: 0 }, events: [{ tokens: 0 }] }; },
      next: () => ({ kind: "decision", actorId: "p1", opportunityId: "opening", actionSchema: objectSchema({ kind: { const: "take" } }), instructions: "Take" }),
      propose: ({ command, state }) => {
        if (command.kind !== "action" || !options.acceptForeignAction && command.actorId !== "p1") throw new CompetitionRuntimeError("invalid_action", "Choose the active seat");
        const next = { tokens: state.tokens + 2 };
        return { state: next, events: [next] };
      },
      replay: ({ events }) => ({ state: events.at(-1)! }),
      observe: () => ({ observation: options.leak ? { secret: "a hidden token" } : {} }),
      context: () => ({ system: "game", user: "take", compactableHistory: [] }),
      present: () => [], result: () => ({ orderedPlayerIds: roster }),
    },
  });
  const contract = {} as OperationContracts;
  for (const op of operations) contract[op] = runtime[roleForOperation(op)].operations[op]!;
  const artifact: BuiltCompetitionPackage = { directory: "/ignored-in-fixture", packageDigest: id, manifest: {
    protocolVersion: 1, sdkVersion: "3", packageId: "token-fixture", title: "Token Ridge", version: "1", handoffDigest: id,
    buildImage: id, runtimeImage: id, rendererDigest: id, platform: "wasm32", presentation: { version: 3, viewContract: "scene.v1", backgroundAssetId: "fixture", assets: [] }, files: [], entries: { rules: "rules.js", context: "context.js", presentation: "presentation.js" }, contracts: contract,
    game: { seatCount: 4, criteriaId: "tokens", tiePolicyId: "roster-order", config: { tokenValue: 2 }, communication: [] },
  } };
  const audit = structuredClone(fixtureAudit);
  if (options.expectedKind) {
    const opening = audit.fixtures[0]!.steps[1]!.expect;
    if (opening.kind !== "output") throw new Error("Expected an opening decision");
    const schema = { type: "object", properties: { kind: { const: options.expectedKind } }, required: ["kind"], additionalProperties: false };
    opening.assertions.push({ kind: "equals", path: ["actionSchema"], valueJson: JSON.stringify(JSON.stringify(schema, null, 2)) });
  }
  const { profile } = validateAuthoredConformance(fixtureDesign, audit);
  const bindings = await competitionFixtureBindings(artifact, profile, commission);
  const attempts: string[] = [], receipts = new Map<string, FixtureCaseReceipt>();
  const run = (collectAll = false) => runCompetitionFixtures({ artifact, profile, bindings, commission, collectAll,
    persistAttempt: async attempt => { attempts.push(`${attempt.caseId}:${attempt.operation}:${attempt.phase}`); },
    loadCase: async id => receipts.get(id) ?? null, saveCase: async receipt => { receipts.set(receipt.caseId, receipt); },
    invoke: async ({ operation, body }) => {
      const handler = runtime[roleForOperation(operation)].operations[operation]!;
      const output = validateValue(handler.outputSchema, await handler.run(body));
      const request = makeRequest(id, operation, body, "fixture");
      const { protocolVersion, requestId, packageDigest, inputDigest } = request;
      return { output, request, stderr: "", response: { protocolVersion, requestId, packageDigest, inputDigest, ok: true, output, outputDigest: canonicalDigest(output) } };
    },
  });
  return { run, attempts, receipts };
}

test("the independent runner chains legal state and event history and resumes passing cases", async () => {
  const f = await game(), report = await f.run();
  expect(report.cases).toHaveLength(4);
  expect(f.attempts).toContain("legal-move:replay:completed");
  expect(f.attempts).toContain("cannot-steal-turn:propose:failed");
  const count = f.attempts.length;
  expect(await f.run()).toEqual(report);
  expect(f.attempts).toHaveLength(count);
  const prior = f.receipts.get("opening")!;
  f.receipts.set("opening", { ...prior, bindings: { ...prior.bindings, handoffDigest: canonicalDigest("different handoff") } });
  await expect(f.run()).rejects.toThrow("different immutable inputs");
});

test("independent fixtures reject a schema-valid secret leak and a legal-looking foreign move", async () => {
  const leaking = await game({ leak: true });
  await expect(leaking.run()).rejects.toThrow("view-and-ranking/observe");
  expect(leaking.receipts.has("view-and-ranking")).toBe(false);
  const permissive = await game({ acceptForeignAction: true });
  await expect(permissive.run()).rejects.toThrow("cannot-steal-turn/foreign-turn");
  expect(permissive.receipts.has("cannot-steal-turn")).toBe(false);
});

test("serialized decision schemas compare keys and values independently of JSON formatting", async () => {
  expect((await (await game({ expectedKind: "take" })).run()).cases).toHaveLength(4);
  const wrong = await game({ expectedKind: "give" });
  await expect(wrong.run()).rejects.toThrow('["actionSchema"] (different value)');
});

test("collectAll mode runs every fixture case and returns all failing cases together", async () => {
  const broken = await game({ leak: true, acceptForeignAction: true });
  let caught: unknown;
  try {
    await broken.run(true);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CompetitionFixtureBatchFailure);
  const batch = caught as CompetitionFixtureBatchFailure;
  expect(batch.failures.map(f => f.caseId)).toEqual(["cannot-steal-turn", "view-and-ranking"]);
  expect(batch.message).toContain("2 fixture failures:");
  expect(batch.message).toContain("cannot-steal-turn/foreign-turn");
  expect(batch.message).toContain("view-and-ranking/observe");
});
