import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { operations, roleForOperation, type BundleRole, type OperationContracts } from "@influence/engine/competitions/protocol";
import { validateOperationContracts } from "@influence/engine/competitions/package-integrity";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { auditCompetitionSource, competitionSdkImports, type SourceFile } from "../competition-authoring/source-policy";
import { sdk } from "./sdk";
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

const cachedLibSourceFiles = new Map<string, ts.SourceFile>();
let cachedSdkFiles: Map<string, string> | null = null;
let cachedSdkSourceFiles: Map<string, ts.SourceFile> | null = null;

function loadSdkVirtualFiles(): Map<string, string> {
  if (cachedSdkFiles) return cachedSdkFiles;
  const files = new Map<string, string>();
  files.set("/candidate/__sdk_ambient.d.ts", AMBIENT_SDK_DEPS);
  const sdkDir = resolve(import.meta.dir, "../../../engine/src/competitions");
  if (existsSync(sdkDir)) {
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          files.set(`/candidate/competitions/${rel}`, readFileSync(full, "utf8"));
        }
      }
    };
    walk(sdkDir, "");
  } else {
    // Bundled worker/CLI fallback when engine TypeScript sources are not colocated on disk.
    for (const modulePath of competitionSdkImports.files) {
      files.set(`/candidate/${modulePath}.d.ts`, `declare const sdkExport: Record<string, unknown>; export default sdkExport;`);
    }
    for (const dirPath of competitionSdkImports.directories) {
      files.set(`/candidate/${dirPath}/index.d.ts`, `declare const sdkExport: Record<string, unknown>; export default sdkExport;`);
    }
  }
  cachedSdkFiles = files;
  return files;
}

function getSdkSourceFile(fileName: string): ts.SourceFile | undefined {
  if (!cachedSdkSourceFiles) {
    cachedSdkSourceFiles = new Map();
    for (const [path, content] of loadSdkVirtualFiles()) {
      cachedSdkSourceFiles.set(path, ts.createSourceFile(path, content, ts.ScriptTarget.ES2022, true));
    }
  }
  return cachedSdkSourceFiles.get(fileName);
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
  const sdkFiles = loadSdkVirtualFiles();
  const libDir = dirname(ts.getDefaultLibFilePath(compilerOptions));

  const readVirtual = (fileName: string): string | undefined => {
    if (candidateFiles.has(fileName)) return candidateFiles.get(fileName);
    if (sdkFiles.has(fileName)) return sdkFiles.get(fileName);
    if (fileName.startsWith(libDir + "/") && existsSync(fileName)) {
      return readFileSync(fileName, "utf8");
    }
    return undefined;
  };

  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersion) {
      const candidate = candidateSourceFiles.get(fileName);
      if (candidate) return candidate;
      const sdkSf = getSdkSourceFile(fileName);
      if (sdkSf) return sdkSf;
      if (fileName.startsWith(libDir + "/")) {
        const cached = cachedLibSourceFiles.get(fileName);
        if (cached) return cached;
        if (existsSync(fileName)) {
          const sf = ts.createSourceFile(fileName, readFileSync(fileName, "utf8"), languageVersion, true);
          cachedLibSourceFiles.set(fileName, sf);
          return sf;
        }
      }
      return undefined;
    },
    getDefaultLibFileName: options => join(libDir, ts.getDefaultLibFileName(options)),
    writeFile: () => undefined,
    getCurrentDirectory: () => "/candidate",
    getCanonicalFileName: fileName => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: fileName => candidateFiles.has(fileName) || sdkFiles.has(fileName) || (fileName.startsWith(libDir + "/") && existsSync(fileName)),
    readFile: readVirtual,
    directoryExists: dirName => {
      const prefix = dirName.endsWith("/") ? dirName : dirName + "/";
      if (dirName === "/candidate" || dirName === libDir) return true;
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
