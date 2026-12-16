import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { competitionRoster } from "@influence/engine/competitions/manifest";
import { operations, roleForOperation, type Operation } from "@influence/engine/competitions/protocol";
import { validateValue } from "@influence/engine/competitions/schemas";
import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import type { CompetitionDesign } from "../../services/competitions/authoring/types";
import { validateCompetitionCandidateSources } from "../../services/competitions/package-build";
import { compilePlugin } from "../../competition-sandbox/compiler";
import { evaluatePlugin } from "../../competition-sandbox/vm";
import { readCandidateSources, validateCandidateSourcePackage } from "../check-source";

interface Brief {
  seatCount: number;
  backgroundId: string;
  design: CompetitionDesign;
  outcome: OutcomeRequirement;
}

const scaffold = `import { packageOperations } from "./competitions/package-contract";
import { objectSchema } from "./competitions/schemas";
import { CompetitionRuntimeError } from "./competitions/protocol";

// Replace every placeholder with a closed schema and a deterministic operation.
// Keep the SDK wiring. Run ./house sdk package-contract to inspect its exact types.
const pending = () => { throw new Error("Operation still needs an implementation"); };
const empty = objectSchema({});
export const modules = packageOperations({
  configSchema: empty, stateSchema: empty, eventSchema: empty, actionSchema: empty,
  automaticSchema: {type:"null"}, observationSchema: empty, visibleEventSchema: empty,
  implement: {
    initialize: pending, next: pending, propose: pending, replay: pending,
    observe: pending, context: pending, present: pending, result: pending
  }
});
`;

export async function scaffoldWorkspace(root: string) {
  const source = join(root, "source");
  const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
  const fresh = { flag: "wx" };
  await mkdir(source);
  await writeFile(join(root, "package.json"), JSON.stringify({ version: 1, entries }, null, 2) + "\n", fresh);
  for (const [role, path] of Object.entries(entries)) {
    await writeFile(join(source, path), `import { modules } from "./game";\nexport default modules.${role};\n`, fresh);
  }
  await writeFile(join(source, "game.ts"), scaffold, fresh);
  return { entries, edit: "source/game.ts" };
}

export class GuestError extends Error {
  constructor(operation: Operation, public readonly code: string, message: string) {
    super(`${operation} threw ${code}: ${message}`);
  }
}

/** Read package.json and editable source files without compiling or executing candidate code. */
export async function readWorkspaceDraft(root: string) {
  const { entries } = validateCandidateSourcePackage(JSON.parse(await readFile(join(root, "package.json"), "utf8")));
  const sourceFiles = await readCandidateSources(join(root, "source"));
  validateCompetitionCandidateSources({ sourceFiles, entries });
  return { entries, sourceFiles };
}

// Diagnostics are local to this isolated workspace. In particular, no guest text
// or exception is used to approve a package, record an event or prompt a player.
export async function openWorkspace(root: string) {
  const brief: Brief = JSON.parse(await readFile(join(root, "brief.json"), "utf8"));
  const { entries, sourceFiles } = await readWorkspaceDraft(root);
  const { bundles, contracts } = await compilePlugin(sourceFiles, entries);
  const { design, seatCount, outcome } = brief;
  const roster = competitionRoster(seatCount);
  const commission = { outcome, consequence: { kind: "record_result" }, criteriaId: design.criteriaId, tiePolicyId: design.tiePolicyId };
  const initialize = { roster, commission, config: JSON.parse(design.configJson) as unknown };
  async function invoke<T>(operation: Operation, body: unknown) {
    const contract = contracts[operation];
    validateValue(contract.inputSchema, body, operation + " input");
    const role = roleForOperation(operation);
    const text = await evaluatePlugin(bundles[role], `
      try { return { ok: true, output: await plugin.operations[input.operation].run(input.body) }; }
      catch (error) {
        return { ok: false, code: error instanceof Error && error.code || "error", message: String(error) };
      }
    `, { operation, body });
    const result = JSON.parse(text);
    if (!result.ok) throw new GuestError(operation, result.code, result.message);
    return validateValue<T>(contract.outputSchema, result.output, operation + " output");
  }
  return { design, initialize, invoke, contracts, backgroundId: brief.backgroundId, draft: { entries, sourceFiles } };
}

export type Workspace = Awaited<ReturnType<typeof openWorkspace>>;

export function operationName(name?: string) {
  const op = operations.find(entry => entry === name);
  if (!op) throw new Error("Choose one of " + operations.join(", "));
  return op;
}
