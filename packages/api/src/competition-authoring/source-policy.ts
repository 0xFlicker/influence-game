import ts from "typescript";
import { dirname, join, relative, resolve } from "node:path";

export interface SourceFile { path: string; content: string }

export const competitionSdkImports = {
  files: [
    "competitions/schemas", "competitions/result", "competitions/protocol", "competitions/context", "competitions/package-contract", "competitions/scene",
    "competitions/components/deck", "competitions/components/geometry", "competitions/components/inventory", "competitions/components/ledger",
    "competitions/components/knowledge",
  ],
  directories: ["competitions/components", "competitions/communication"],
} as const;
const sdk = new Set<string>([...competitionSdkImports.files, ...competitionSdkImports.directories]);
const forbidden = new Set([
  "Bun", "process", "Date", "performance", "fetch", "WebSocket", "XMLHttpRequest", "globalThis", "global", "eval", "Function",
  "require", "console", "setTimeout", "setInterval", "crypto", "Worker", "SharedArrayBuffer", "Atomics",
]);

/** Closed, in-memory resolution. A plugin never supplies a path to a host file reader. */
export function auditCompetitionSource(file: SourceFile, snapshot: ReadonlySet<string>) {
  const path = join("/candidate", file.path);
  const source = ts.createSourceFile(path, file.content, ts.ScriptTarget.Latest, true);
  const imports = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) throw new Error("External import denied: " + specifier);
      const target = relative("/candidate", resolve(dirname(path), specifier)).replace(/\.(?:ts|js)$/, "");
      const module = sdk.has(target) ? target : [target + ".ts", target + ".js"].find(name => snapshot.has(name));
      if (!module || target.startsWith("../")) throw new Error("Import outside the source snapshot and SDK: " + specifier);
      imports.set(specifier, module);
    }
    if (ts.isIdentifier(node) && forbidden.has(node.text)) throw new Error("Forbidden candidate ambient API " + node.text);
    if (ts.isImportEqualsDeclaration(node) || ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) throw new Error("Candidate dynamic imports are forbidden");
    if (ts.isPropertyAccessExpression(node) && ["random", "constructor", "__proto__"].includes(node.name.text)) throw new Error("Candidate nondeterministic or reflective property access is forbidden");
    if (ts.isStringLiteral(node) && ["constructor", "__proto__"].includes(node.text)) throw new Error("Candidate reflective property access is forbidden");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}
