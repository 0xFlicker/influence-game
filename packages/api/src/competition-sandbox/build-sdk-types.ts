import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

export interface SdkTypeBundle {
  sdkFiles: Record<string, string>;
  tsLibs: Record<string, string>;
}

const LIB_REF_RE = /\/\/\/\s*<reference\s+lib="([^"]+)"\s*\/>/g;

function collectTsLibs(): Record<string, string> {
  const defaultLibPath = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.ES2022 });
  const libDir = dirname(defaultLibPath);
  const visited = new Set<string>();
  const libs: Record<string, string> = {};
  const queue: string[] = [ts.getDefaultLibFileName({ target: ts.ScriptTarget.ES2022 })];

  while (queue.length > 0) {
    const fileName = queue.shift()!;
    if (visited.has(fileName)) continue;
    visited.add(fileName);
    const fullPath = join(libDir, fileName);
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, "utf8");
    libs[fileName] = content;
    for (const match of content.matchAll(LIB_REF_RE)) {
      const refName = `lib.${match[1]!.toLowerCase()}.d.ts`;
      if (!visited.has(refName)) queue.push(refName);
    }
  }
  return libs;
}

function collectSdkFiles(): Record<string, string> {
  const sdkDir = resolve(import.meta.dir, "../../../engine/src/competitions");
  if (!existsSync(sdkDir)) {
    throw new Error(`Competition SDK source directory missing at ${sdkDir}`);
  }
  const sdkFiles: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        sdkFiles[`competitions/${rel}`] = readFileSync(full, "utf8");
      }
    }
  };
  walk(sdkDir, "");
  return sdkFiles;
}

/**
 * Bundles the real competition SDK TypeScript sources and the transitive ES2022
 * TypeScript standard library declarations so bundled API/worker images and the
 * offline Codex workbench typecheck plugins identically to source checkouts.
 */
export function bundleSdkTypesJson(): string {
  const bundle: SdkTypeBundle = {
    sdkFiles: collectSdkFiles(),
    tsLibs: collectTsLibs(),
  };
  return JSON.stringify(bundle);
}
