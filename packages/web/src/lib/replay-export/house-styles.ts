import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import postcss from "postcss";
import tailwind from "tailwindcss";
import autoprefixer from "autoprefixer";
import tailwindConfig from "../../../tailwind.config";

/** Browser and offline pictures share the House reset, tokens and component styles. */
export async function writeHouseStylesheet(directory: string): Promise<string> {
  const webRoot = resolve(import.meta.dir, "../../..");
  const source = join(webRoot, "src/app/globals.css");
  const css = await postcss([
    tailwind({ ...tailwindConfig, content: [join(webRoot, "src/**/*.{ts,tsx}")] }),
    autoprefixer,
  ]).process(await readFile(source, "utf8"), { from: source });
  const path = resolve(directory, "house.css");
  await writeFile(path, css.css);
  return path;
}
