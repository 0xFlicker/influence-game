import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { competitionBackgrounds } from "@influence/engine/competitions/backgrounds";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { sdk } from "../competition-sandbox/sdk";
import { sdkTypesJson } from "../competition-sandbox/sdk-types";
import { typecheckPluginSources } from "../competition-sandbox/compiler";
import { evaluatePlugin } from "../competition-sandbox/vm";
import { readCompetitionBackground } from "../services/competitions/authoring/background";
import { fixtureHarnessDigest } from "../services/competitions/qualification/harness-sources";
import { buildTrustedPuzzlerRenderer } from "../services/puzzler/renderer-build";

// Run from the final image without a checkout, network, database or model key.
const root = join(import.meta.dir, "puzzler");
const tools = unzipSync(await Bun.file(join(root, "author.zip")).bytes());
const skill = ".agents/skills/build-house-competition/";
for (const name of ["house", "bin/house.js", "bin/preview.js", "bin/puzzler/renderer.js", "bin/puzzler/sdk.js", "bin/puzzler/sdk-types.json",
  skill + "SKILL.md", ...["package-contract", "presentation-components", "scenarios"].map(name => skill + "references/" + name + ".md")]) {
  if (!tools[name]?.length) throw new Error("Missing Puzzler authoring tool " + name);
}
if (!Buffer.from(sdk).equals(tools["bin/puzzler/sdk.js"]!)) throw new Error("Puzzler workbench SDK differs from the host SDK");
if (!Buffer.from(sdkTypesJson).equals(tools["bin/puzzler/sdk-types.json"]!)) throw new Error("Puzzler workbench SDK type bundle differs from the host SDK type bundle");
const typeErrors = typecheckPluginSources([
  {
    path: "check.ts",
    content: 'import { objectSchema } from "./competitions/schemas";\nimport type { PackageInput } from "./competitions/package-contract";\nexport const s = objectSchema({ ok: { type: "boolean" } });\nexport type T = PackageInput;\n',
  },
]);
if (typeErrors.length > 0) throw new Error("Puzzler runtime typechecker rejected valid named SDK imports: " + typeErrors.join("; "));
const renderer = await buildTrustedPuzzlerRenderer(root, true);
if (!Buffer.from(renderer.bytes).equals(tools["bin/puzzler/renderer.js"]!)) throw new Error("Puzzler preview renderer differs from the packaged renderer");
for (const room of competitionBackgrounds) await readCompetitionBackground(root, room.id);
const input = { harness: fixtureHarnessDigest(), renderer: renderer.digest };
const result = await evaluatePlugin(sdk, 'return sdk.default["competitions/schemas"].canonicalDigest(input)', input);
if (JSON.parse(result) !== canonicalDigest(input)) throw new Error("QuickJS and the Puzzler host disagree on artifact identity");

const directory = await mkdtemp(join(tmpdir(), "house-compiler-"));
try {
  await mkdir(join(directory, "puzzler"));
  await writeFile(join(directory, "puzzler/sdk.js"), tools["bin/puzzler/sdk.js"]!);
  await writeFile(join(directory, "puzzler/sdk-types.json"), tools["bin/puzzler/sdk-types.json"]!);
  await writeFile(join(directory, "house.js"), tools["bin/house.js"]!);
  const cli = await Bun.$`${process.execPath} house.js sdk`.cwd(directory).quiet();
  const modules: string[] = cli.json();
  if (!modules.includes("scene") || !modules.includes("communication")) throw new Error("Incomplete Puzzler SDK");
  console.log("Puzzler runtime verified", { modules: modules.length, rooms: competitionBackgrounds.length, ...input });
} finally {
  await rm(directory, { recursive: true, force: true });
}
