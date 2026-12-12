import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveCliApiSession } from "@influence/engine/cli-api-session";
import { preparePuzzlerExport, renderPuzzlerExport, type PuzzlerSelection } from "../lib/replay-export/puzzler";

const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { "api-base-url": { type: "string", default: "http://localhost:3000" }, "web-base-url": { type: "string", default: "http://localhost:3001" }, audience: { type: "string", default: "combined" }, output: { type: "string" }, selection: { type: "string" }, "prepare-only": { type: "boolean" } } });
const gameId = positionals[0];
if (!gameId || positionals.length !== 1 || !values.output || !["combined", "public", "operator"].includes(values.audience)) throw new Error("Usage: bun run src/scripts/export-puzzler.ts <game-id> --output <file.mp4> [--selection file.json] [--audience combined|public|operator] [--prepare-only]");
const output = resolve(values.output); const directory = `${output}.bundle`;
if (await Bun.file(output).exists() || await Bun.file(`${directory}/puzzler-manifest.json`).exists()) throw new Error("Choose a new output path; accepted export artifacts are never overwritten");
const token = await resolveCliApiSession({
  apiOrigin: values["api-base-url"], webOrigin: values["web-base-url"], requiredPermissions: ["manage_competitions"],
});
const selection = values.selection ? await Bun.file(resolve(values.selection)).json() as PuzzlerSelection : undefined;
const manifest = await preparePuzzlerExport({ apiOrigin: values["api-base-url"], token, gameId, audience: values.audience as "combined" | "public" | "operator", directory, selection });
if (!values["prepare-only"]) await renderPuzzlerExport(manifest, directory, output);
console.log(JSON.stringify({ gameId, sourceDigest: manifest.sourceDigest, rendererDigest: manifest.rendererDigest, bundle: directory, output: values["prepare-only"] ? null : output }));
