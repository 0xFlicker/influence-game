import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** Repository-relative production sources for reproducible worker and evaluation evidence. */
export async function listEngineSources(
  checkoutRoot: string,
  directory = "packages/engine/src",
): Promise<string[]> {
  const entries = await readdir(join(checkoutRoot, directory), { withFileTypes: true });
  const paths = await Promise.all(
    entries.map(async (entry) => {
      if (entry.name === "__tests__" || entry.name.endsWith(".test.ts")) return [];
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return listEngineSources(checkoutRoot, path);
      return entry.isFile() && path.endsWith(".ts") ? [path] : [];
    }),
  );
  return paths.flat().sort();
}

export async function listInfluenceAgentSources(checkoutRoot: string): Promise<string[]> {
  return ["packages/engine/src/agent.ts", ...(await listEngineSources(checkoutRoot, "packages/engine/src/agent"))];
}
