import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { packPortableDirectory } from "../services/competitions/portable-package";

const [directory, output, extra] = process.argv.slice(2);
if (!directory || !output || extra) {
  console.error("Usage: bun run puzzler:pack <game-source-directory> <output.zip>");
  process.exitCode = 1;
} else {
  const root = resolve(import.meta.dir, "../../../..");
  const bytes = await packPortableDirectory(root, resolve(directory));
  await writeFile(output, bytes);
  console.log("Wrote " + output);
}
