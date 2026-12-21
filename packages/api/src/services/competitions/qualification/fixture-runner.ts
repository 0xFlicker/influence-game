import { fixtureHarnessDigest } from "./harness-sources";
import { competitionRoster, type BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import { CompetitionRuntimeError } from "@influence/engine/competitions/protocol";
import type { HouseCommission } from "@influence/engine/competitions/result";
import { canonicalDigest, digestSchema, validateValue, type Digest } from "@influence/engine/competitions/schemas";
import { runCompetitionOperation, SandboxPackageError } from "../sandbox";
import { parseFixtureObject, setFixtureInput, type CompetitionFixture, type CompetitionFixtureProfile, type FixtureStep } from "./fixtures";
interface QualificationAttempt {
  caseId: string;
  sequence: number;
  operation: import("@influence/engine/competitions/protocol").Operation;
  phase: "started" | "completed" | "failed";
  body: unknown;
  output?: unknown;
  error?: { name: string; message: string; code?: string };
  diagnostics?: string;
  request?: unknown;
  response?: unknown;
}


export interface FixtureBindings {
  packageDigest: Digest;
  designDigest: Digest;
  handoffDigest: Digest;
  commissionDigest: Digest;
  runtimeImage: Digest;
  rendererDigest: Digest;
  profileDigest: Digest;
  harnessDigest: Digest;
}
export interface FixtureCaseReceipt {
  caseId: string;
  bindings: FixtureBindings;
  stepIds: string[];
  outcomeDigest: Digest;
}
export interface CompetitionFixtureReport { version: 1; scope: "independent_fixtures"; bindings: FixtureBindings; cases: FixtureCaseReceipt[] }
export class CompetitionFixtureFailure extends Error {
  override name = "CompetitionFixtureFailure";
  constructor(public readonly caseId: string, public readonly stepId: string, message: string, cause?: unknown) {
    super(`${caseId}/${stepId}: ${message}`, { cause });
  }
}

export class CompetitionFixtureBatchFailure extends CompetitionFixtureFailure {
  override name = "CompetitionFixtureBatchFailure";
  constructor(public readonly failures: readonly CompetitionFixtureFailure[]) {
    const first = failures[0]!;
    const summary = failures.length === 1
      ? first.message
      : `${failures.length} fixture failures:\n${failures.map(f => `- ${f.message}`).join("\n")}`;
    super(first.caseId, first.stepId, summary, first.cause);
    this.message = summary;
  }
}

export async function competitionFixtureBindings(artifact: Pick<BuiltCompetitionPackage, "manifest" | "packageDigest">, profile: CompetitionFixtureProfile, commission: HouseCommission): Promise<FixtureBindings> {
  const { digest, ...profileBody } = profile;
  if (canonicalDigest(profileBody) !== digest) throw new Error("Frozen competition fixtures do not match their digest");
  const game = artifact.manifest.game;
  if (!game || game.criteriaId !== commission.criteriaId || game.tiePolicyId !== commission.tiePolicyId) throw new Error("Independent fixtures require the package's frozen commission criteria");
  return { packageDigest: artifact.packageDigest, designDigest: profile.designDigest, handoffDigest: artifact.manifest.handoffDigest,
    commissionDigest: canonicalDigest(commission), runtimeImage: artifact.manifest.runtimeImage, rendererDigest: artifact.manifest.rendererDigest, profileDigest: digest, harnessDigest: fixtureHarnessDigest() };
}

function at(value: unknown, path: readonly string[]): { found: boolean; value?: unknown } {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return { found: false };
    current = (current as Record<string, unknown>)[key];
  }
  return { found: true, value: current };
}

/** No author-controlled executable expression or prototype lookup is used for a fixture. */
function stepInput(step: FixtureStep, initialize: { roster: string[]; commission: HouseCommission; config: unknown }, outputs: ReadonlyMap<string, unknown>): unknown {
  const input = parseFixtureObject(step.inputJson, "Fixture step input");
  if (step.operation === "initialize") return { ...input, ...initialize };
  for (const binding of step.bindings) {
    const values = binding.sources.map(source => {
      const selected = at(outputs.get(source.step), source.path);
      if (!outputs.has(source.step) || !selected.found) throw new Error("Candidate output did not supply a fixture input");
      return selected.value;
    });
    const value = binding.combine === "value" ? values[0] : values.flatMap(value => {
      if (!Array.isArray(value)) throw new Error("Candidate output did not supply fixture history as an array");
      return value;
    });
    setFixtureInput(input, binding.targetPath, value);
  }
  return input;
}

function verifyCase(receipt: FixtureCaseReceipt, fixture: CompetitionFixture, bindings: FixtureBindings): void {
  if (receipt.caseId !== fixture.id || canonicalDigest(receipt.bindings) !== canonicalDigest(bindings)
    || canonicalDigest(receipt.stepIds) !== canonicalDigest(fixture.steps.map(step => step.id))) {
    throw new Error("Competition fixture receipt belongs to different immutable inputs");
  }
  validateValue(digestSchema, receipt.outcomeDigest, "fixture outcome digest");
}

export function verifyCompetitionFixtureReport(report: CompetitionFixtureReport, profile: CompetitionFixtureProfile, bindings: FixtureBindings): void {
  if (report.version !== 1 || report.scope !== "independent_fixtures" || canonicalDigest(report.bindings) !== canonicalDigest(bindings)
    || canonicalDigest(report.cases.map(receipt => receipt.caseId)) !== canonicalDigest(profile.fixtures.map(fixture => fixture.id))) {
    throw new Error("Competition fixture report does not cover the frozen test plan");
  }
  for (const [index, fixture] of profile.fixtures.entries()) verifyCase(report.cases[index]!, fixture, bindings);
}

// The SDK serializes these two schema objects for transport. Comparing the
// serialization made a valid action fail whenever the author changed key order.
function matchesOutput(operation: FixtureStep["operation"], path: string[], value: unknown, expected: unknown) {
  const schema = operation === "next" && ((path.length === 1 && path[0] === "actionSchema")
    || (path.length === 3 && path[0] === "tools" && path[2] === "inputSchema"));
  if (!schema) return canonicalDigest(value) === canonicalDigest(expected);
  if (typeof value !== "string" || typeof expected !== "string") return false;
  try {
    return canonicalDigest(parseFixtureObject(value, "Decision schema")) === canonicalDigest(parseFixtureObject(expected, "Expected schema"));
  } catch {
    return false;
  }
}

export async function runCompetitionFixtures(input: {
  artifact: BuiltCompetitionPackage;
  profile: CompetitionFixtureProfile;
  bindings: FixtureBindings;
  commission: HouseCommission;
  persistAttempt(attempt: QualificationAttempt): Promise<void>;
  loadCase(caseId: string): Promise<FixtureCaseReceipt | null>;
  saveCase(receipt: FixtureCaseReceipt): Promise<void>;
  invoke?: typeof runCompetitionOperation;
  /** When true, evaluate every fixture case and throw a CompetitionFixtureBatchFailure with all failures instead of stopping at the first error. */
  collectAll?: boolean;
}): Promise<CompetitionFixtureReport> {
  const { artifact, profile, bindings, collectAll = false } = input;
  if (canonicalDigest(await competitionFixtureBindings(artifact, profile, input.commission)) !== canonicalDigest(bindings)) throw new Error("Competition fixture bindings changed before qualification");
  const game = artifact.manifest.game!;
  const initialize = { roster: competitionRoster(game.seatCount), commission: input.commission, config: game.config };
  const invoke = input.invoke ?? runCompetitionOperation;
  const cases: FixtureCaseReceipt[] = [];
  const failures: CompetitionFixtureFailure[] = [];
  for (const fixture of profile.fixtures) {
    const cached = await input.loadCase(fixture.id);
    if (cached) { verifyCase(cached, fixture, bindings); cases.push(cached); continue; }
    const outputs = new Map<string, unknown>();
    const outcome: unknown[] = [];
    let caseFailure: CompetitionFixtureFailure | null = null;
    for (const [index, step] of fixture.steps.entries()) {
      const fail = (message: string, cause?: unknown) => new CompetitionFixtureFailure(fixture.id, step.id, message, cause);
      let body: unknown;
      try {
        body = stepInput(step, initialize, outputs);
        validateValue(artifact.manifest.contracts[step.operation].inputSchema, body, "candidate input");
      } catch (error) {
        caseFailure = fail("Candidate rejected the independently specified operation input", error);
        break;
      }
      const identity = { caseId: fixture.id, sequence: index + 1, body, operation: step.operation };
      await input.persistAttempt({ ...identity, phase: "started" });
      let result: Awaited<ReturnType<typeof invoke>>;
      try { result = await invoke({ package: artifact, operation: step.operation, body }); }
      catch (error) {
        const typed = error instanceof CompetitionRuntimeError;
        const message = error instanceof Error ? error.message : String(error);
        await input.persistAttempt({ ...identity, phase: "failed", error: { name: error instanceof Error ? error.name : "Error", message, ...(typed && { code: error.code }) } });
        if (typed && step.expect.kind === "error" && error.code === step.expect.code) { outcome.push({ error: error.code }); continue; }
        if (typed || error instanceof SandboxPackageError) {
          caseFailure = fail("Candidate returned an unexpected operation error", error);
          break;
        }
        throw error;
      }
      await input.persistAttempt({ ...identity, phase: "completed", output: result.output, request: result.request, response: result.response, diagnostics: result.stderr });
      if (step.expect.kind === "error") {
        caseFailure = fail("Candidate accepted an operation the frozen fixture rejects");
        break;
      }
      for (const assertion of step.expect.assertions) {
        const actual = at(result.output, assertion.path);
        const passes = assertion.kind === "absent" ? !actual.found : actual.found && matchesOutput(step.operation, assertion.path, actual.value, JSON.parse(assertion.valueJson));
        if (!passes) {
          caseFailure = fail("Candidate output contradicts the frozen fixture expectation at "
            + JSON.stringify(assertion.path) + (assertion.kind === "absent" ? " (field should be absent)" : actual.found ? " (different value)" : " (field missing)"));
          break;
        }
      }
      if (caseFailure) break;
      outputs.set(step.id, result.output);
      outcome.push({ outputDigest: canonicalDigest(result.output) });
    }
    if (caseFailure) {
      if (!collectAll) throw caseFailure;
      failures.push(caseFailure);
      continue;
    }
    const receipt = { caseId: fixture.id, bindings: structuredClone(bindings), stepIds: fixture.steps.map(step => step.id), outcomeDigest: canonicalDigest(outcome) };
    await input.saveCase(receipt);
    cases.push(receipt);
  }
  if (failures.length > 0) {
    throw new CompetitionFixtureBatchFailure(failures);
  }
  if (canonicalDigest(await competitionFixtureBindings(artifact, profile, input.commission)) !== canonicalDigest(bindings)) throw new Error("Competition fixture bindings changed during qualification");
  const report = { version: 1 as const, scope: "independent_fixtures" as const, bindings, cases };
  verifyCompetitionFixtureReport(report, profile, bindings);
  return report;
}
