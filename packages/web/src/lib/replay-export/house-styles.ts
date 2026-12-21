import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import postcss from "postcss";
import tailwind from "tailwindcss";
import autoprefixer from "autoprefixer";
import tailwindConfig from "../../../tailwind.config";

const defaultWebRoot = resolve(import.meta.dir, "../../..");

/** Shared Tailwind content globs aligned 1-to-1 with `computeHouseReplayBundleDigest` exclusions. */
export function houseStylesheetContentGlobs(webRoot = defaultWebRoot): string[] {
  return [
    join(webRoot, "src/**/*.{ts,tsx}"),
    `!${join(webRoot, "src/**/__tests__/**")}`,
    `!${join(webRoot, "src/**/*.test.*")}`,
  ];
}

/** Browser and offline pictures share the House reset, tokens and component styles. */
export async function writeHouseStylesheet(
  directory: string,
  webRoot = defaultWebRoot,
): Promise<string> {
  const source = join(webRoot, "src/app/globals.css");
  const css = await postcss([
    tailwind({ ...tailwindConfig, content: houseStylesheetContentGlobs(webRoot) }),
    autoprefixer,
  ]).process(await readFile(source, "utf8"), { from: source });
  const path = resolve(directory, "house.css");
  await writeFile(path, css.css);
  return path;
}
