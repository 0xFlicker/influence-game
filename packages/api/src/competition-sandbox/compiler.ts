import ts from "typescript";
import { operations, roleForOperation, type BundleRole, type OperationContracts } from "@influence/engine/competitions/protocol";
import { validateOperationContracts } from "@influence/engine/competitions/package-integrity";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { auditCompetitionSource, type SourceFile } from "../competition-authoring/source-policy";
import { sdk } from "./sdk";
import { evaluatePlugin, runtimeDigest } from "./vm";

type CandidateCompilationCode = "source" | "entries" | "source_policy" | "typecheck" | "runtime_contract";
export class CandidateCompilationError extends Error {
  override name = "CandidateCompilationError";
  constructor(public readonly code: CandidateCompilationCode, message: string, options?: ErrorOptions) { super(message, options); }
}

export const compilerDigest = canonicalDigest({ compiler: 1, typescript: ts.version, sdk, runtimeDigest });

function compileModule(file: SourceFile, snapshot: ReadonlySet<string>): string {
  let imports: Map<string, string>;
  try { imports = auditCompetitionSource(file, snapshot); }
  catch (cause) { throw new CandidateCompilationError("source_policy", `${file.path}: ${cause}`, { cause }); }
  const result = ts.transpileModule(file.content, {
    fileName: file.path, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, newLine: ts.NewLineKind.LineFeed },
  });
  if (result.diagnostics?.length) {
    const diagnostics = result.diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    throw new CandidateCompilationError("typecheck", `${file.path}: ${diagnostics.join("\n")}`);
  }
  // The only loader is this local map inside QuickJS. Never import or evaluate
  // plugin JS in the host, including when reading its declared contracts.
  return `[${JSON.stringify(file.path)}, [new Map(${JSON.stringify([...imports])}), function(exports, require, module) {
${result.outputText}
}]]`;
}

export async function compilePlugin(sourceFiles: readonly SourceFile[], entries: Record<BundleRole, string>) {
  const snapshot = new Set(sourceFiles.map(file => file.path));
  const modules = [...sourceFiles].sort((a,b) => a.path < b.path ? -1 : 1).map(file => compileModule(file, snapshot));
  const bundles = {} as Record<BundleRole, string>;
  const contracts = {} as OperationContracts;
  for (const role of ["rules", "context", "presentation"] as const) {
    const bundle = `${sdk}
const plugin = (() => {
  const modules = new Map([${modules.join(",\n")}]);
  const cache = new Map(Object.entries(sdk.default));
  function load(path) {
    if (cache.has(path)) return cache.get(path);
    const [imports, factory] = modules.get(path);
    const module = {exports:{}};
    cache.set(path, module.exports);
    factory(module.exports, name => load(imports.get(name)), module);
    cache.set(path, module.exports);
    return module.exports;
  }
  return load(${JSON.stringify(entries[role])}).default;
})();`;
    bundles[role] = bundle;
    const expected = operations.filter(op => roleForOperation(op) === role).sort();
    try {
      const declarations: unknown = JSON.parse(await evaluatePlugin(bundle, `
        if (plugin.role !== "${role}" || Object.keys(plugin).sort().join() !== "operations,role")
          throw Error("Invalid plugin role");
        return Object.fromEntries(Object.entries(plugin.operations).map(([name, op]) => {
          if (Object.keys(op).sort().join() !== "inputSchema,outputSchema,run" || typeof op.run !== "function")
            throw Error("Invalid operation");
          return [name, {inputSchema:op.inputSchema, outputSchema:op.outputSchema}];
        }));`));
      if (!declarations || typeof declarations !== "object" || JSON.stringify(Object.keys(declarations).sort()) !== JSON.stringify(expected)) {
        throw new Error("Missing or cross-role operation");
      }
      Object.assign(contracts, declarations);
    } catch (cause) {
      throw new CandidateCompilationError("runtime_contract", `Could not load ${role} contracts: ${cause}`, { cause });
    }
  }
  try { validateOperationContracts(contracts); }
  catch (cause) { throw new CandidateCompilationError("runtime_contract", `Invalid operation schemas: ${cause}`, { cause }); }
  return { bundles, contracts };
}
