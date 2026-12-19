import ts from "typescript";
import { operations, roleForOperation, type BundleRole, type OperationContracts } from "@influence/engine/competitions/protocol";
import { validateOperationContracts } from "@influence/engine/competitions/package-integrity";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { auditCompetitionSource, type SourceFile } from "../competition-authoring/source-policy";
import { sdk } from "./sdk";
import { sdkTypes, type SdkTypeBundle } from "./sdk-types";
import { evaluatePlugin, runtimeDigest } from "./vm";

type CandidateCompilationCode = "source" | "entries" | "source_policy" | "typecheck" | "runtime_contract";
export class CandidateCompilationError extends Error {
  override name = "CandidateCompilationError";
  constructor(public readonly code: CandidateCompilationCode, message: string, options?: ErrorOptions) { super(message, options); }
}

export const compilerDigest = canonicalDigest({ compiler: 1, typescript: ts.version, sdk, runtimeDigest });

const AMBIENT_SDK_DEPS = `
declare module "ajv" {
  export interface ValidateFunction {
    (data: unknown): boolean;
    errors?: Array<{ instancePath?: string; message?: string }> | null;
  }
  export default class Ajv {
    constructor(opts?: Record<string, unknown>);
    compile(schema: object): ValidateFunction;
  }
}
declare module "@influence/prompt-lab-protocol" {
  export function hashCanonicalJson(value: unknown): string;
}
declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): { digest(encoding: "hex"): string };
  };
}
`;

const VIRTUAL_TS_LIB_DIR = "/__ts_lib";
let cachedDefaultBundleState: {
  sdkFiles: Map<string, string>;
  sdkSourceFiles: Map<string, ts.SourceFile>;
  libFiles: Map<string, string>;
  libSourceFiles: Map<string, ts.SourceFile>;
} | null = null;

function buildVirtualTypeState(bundle: SdkTypeBundle) {
  const sdkFiles = new Map<string, string>();
  const sdkSourceFiles = new Map<string, ts.SourceFile>();
  sdkFiles.set("/candidate/__sdk_ambient.d.ts", AMBIENT_SDK_DEPS);
  sdkSourceFiles.set(
    "/candidate/__sdk_ambient.d.ts",
    ts.createSourceFile("/candidate/__sdk_ambient.d.ts", AMBIENT_SDK_DEPS, ts.ScriptTarget.ES2022, true),
  );
  for (const [relPath, content] of Object.entries(bundle.sdkFiles)) {
    const virtualPath = `/candidate/${relPath}`;
    sdkFiles.set(virtualPath, content);
    sdkSourceFiles.set(virtualPath, ts.createSourceFile(virtualPath, content, ts.ScriptTarget.ES2022, true));
  }
  const libFiles = new Map<string, string>();
  const libSourceFiles = new Map<string, ts.SourceFile>();
  for (const [libName, content] of Object.entries(bundle.tsLibs)) {
    const virtualPath = `${VIRTUAL_TS_LIB_DIR}/${libName}`;
    libFiles.set(virtualPath, content);
    libSourceFiles.set(virtualPath, ts.createSourceFile(virtualPath, content, ts.ScriptTarget.ES2022, true));
  }
  return { sdkFiles, sdkSourceFiles, libFiles, libSourceFiles };
}

function getVirtualTypeState(bundle?: SdkTypeBundle) {
  if (bundle) return buildVirtualTypeState(bundle);
  if (!cachedDefaultBundleState) {
    cachedDefaultBundleState = buildVirtualTypeState(sdkTypes);
  }
  return cachedDefaultBundleState;
}

function formatDiagnostic(diagnostic: ts.Diagnostic): string {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  if (!diagnostic.file) return message;
  const path = diagnostic.file.fileName.replace(/^\/candidate\//, "");
  if (diagnostic.start === undefined) return `${path}: ${message}`;
  const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
  return `${path}(${line + 1},${character + 1}): TS${diagnostic.code}: ${message}`;
}

/**
 * Full semantic TypeScript check via ts.createProgram + getPreEmitDiagnostics
 * against the bundled SDK definitions in an isolated virtual filesystem.
 */
export function typecheckPluginSources(
  sourceFiles: readonly SourceFile[],
  _entries?: Record<BundleRole, string>,
  typeBundle?: SdkTypeBundle,
): string[] {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    noEmit: true,
    strict: false,
    noImplicitAny: false,
    strictNullChecks: false,
    allowJs: true,
    esModuleInterop: true,
    skipLibCheck: true,
    types: [],
  };
  const candidateFiles = new Map<string, string>();
  const candidateSourceFiles = new Map<string, ts.SourceFile>();
  for (const file of sourceFiles) {
    const virtualPath = `/candidate/${file.path}`;
    candidateFiles.set(virtualPath, file.content);
    candidateSourceFiles.set(virtualPath, ts.createSourceFile(virtualPath, file.content, ts.ScriptTarget.ES2022, true));
  }
  const { sdkFiles, sdkSourceFiles, libFiles, libSourceFiles } = getVirtualTypeState(typeBundle);

  const readVirtual = (fileName: string): string | undefined => {
    if (candidateFiles.has(fileName)) return candidateFiles.get(fileName);
    if (sdkFiles.has(fileName)) return sdkFiles.get(fileName);
    if (libFiles.has(fileName)) return libFiles.get(fileName);
    return undefined;
  };

  const host: ts.CompilerHost = {
    getSourceFile(fileName) {
      const candidate = candidateSourceFiles.get(fileName);
      if (candidate) return candidate;
      const sdkSf = sdkSourceFiles.get(fileName);
      if (sdkSf) return sdkSf;
      return libSourceFiles.get(fileName);
    },
    getDefaultLibFileName: options => `${VIRTUAL_TS_LIB_DIR}/${ts.getDefaultLibFileName(options)}`,
    writeFile: () => undefined,
    getCurrentDirectory: () => "/candidate",
    getCanonicalFileName: fileName => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: fileName => candidateFiles.has(fileName) || sdkFiles.has(fileName) || libFiles.has(fileName),
    readFile: readVirtual,
    directoryExists: dirName => {
      const prefix = dirName.endsWith("/") ? dirName : dirName + "/";
      if (dirName === "/candidate" || dirName === VIRTUAL_TS_LIB_DIR) return true;
      for (const path of candidateFiles.keys()) if (path.startsWith(prefix)) return true;
      for (const path of sdkFiles.keys()) if (path.startsWith(prefix)) return true;
      return false;
    },
    getDirectories: () => [],
  };

  const rootNames = [...candidateFiles.keys(), "/candidate/__sdk_ambient.d.ts"];
  const program = ts.createProgram(rootNames, compilerOptions, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(diagnostic => {
    if (!diagnostic.file) return diagnostic.category === ts.DiagnosticCategory.Error;
    return candidateFiles.has(diagnostic.file.fileName) && diagnostic.category === ts.DiagnosticCategory.Error;
  });
  return diagnostics.map(formatDiagnostic);
}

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

export async function compilePlugin(
  sourceFiles: readonly SourceFile[],
  entries: Record<BundleRole, string>,
  options: { typecheck?: boolean } = {},
) {
  const snapshot = new Set(sourceFiles.map(file => file.path));
  const sorted = [...sourceFiles].sort((a,b) => a.path < b.path ? -1 : 1);
  // First enforce source policy and syntax on every file.
  const modules = sorted.map(file => compileModule(file, snapshot));
  if (options.typecheck) {
    const semanticErrors = typecheckPluginSources(sorted, entries);
    if (semanticErrors.length > 0) {
      throw new CandidateCompilationError("typecheck", semanticErrors.slice(0, 20).join("\n"));
    }
  }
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
