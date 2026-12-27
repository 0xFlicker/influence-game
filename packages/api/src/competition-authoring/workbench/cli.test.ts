import { counter } from "./test-counter";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureDesign } from "../../services/competitions/authoring/test-fixtures";
import { openWorkspace, scaffoldWorkspace } from "./workspace";
import { runScenario } from "./scenario";
import { sdk } from "../../competition-sandbox/sdk";
import { sdkTypesJson } from "../../competition-sandbox/sdk-types";

const root = await mkdtemp(join(tmpdir(), "puzzler-workbench-"));
const script = join(root, "bin", "house.js");
const source = join(root, "source", "game.ts");
const brief = { design: fixtureDesign, outcome: { kind: "selection", direction: "bottom", count: 1 }, seatCount: 2, backgroundId: "room" };

beforeAll(async () => {
  await mkdir(join(root, "bin/puzzler"), { recursive: true });
  // Run `bun build` in a child process (matching codex-workspace.ts) so prior
  // in-process Bun.build calls in the same test shard cannot poison resolver state.
  const build = Bun.spawnSync(
    [process.execPath, "build", join(import.meta.dir, "cli.ts"), "--target=bun", "--outfile", script],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (build.exitCode !== 0) {
    throw new Error(`Failed to bundle the author workbench: ${build.stderr.toString() || build.stdout.toString()}`);
  }
  await writeFile(join(root, "bin/puzzler/sdk.js"), sdk);
  await writeFile(join(root, "bin/puzzler/sdk-types.json"), sdkTypesJson);
  await writeFile(join(root, "brief.json"), JSON.stringify(brief));
});
afterAll(async () => rm(root, { recursive: true, force: true }));

function cli(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, script, ...args], { cwd: root, env: {}, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
}

const action = { kind: "take" };
const scenario = {
  audience: { kind: "seat", playerId: "p2" },
  steps: [
    { lookup: "peek", input: {} },
    { reject: { kind: "action", actorId: "p2", opportunityId: "turn", action } },
    { action },
  ],
  expect: [
    { path: ["observation", "tokens"], equals: -1 },
    { path: ["lookups", "0", "data", "tokens"], equals: 2 },
    { path: ["result", "outcome", "playerIds"], equals: ["p2"] },
  ],
};

test("standalone offline CLI scaffolds, checks, probes, previews and submits source files alone", async () => {
  expect(cli("sdk", "package-contract")).toContain("interface PackageInput");
  expect(cli("init")).toContain("source/game.ts");
  expect(() => cli("init")).toThrow("EEXIST");
  expect(() => cli("submit")).toThrow("Invalid initialize input");
  expect(await Bun.file(join(root, "outputs/draft.json")).exists()).toBe(false);
  // ./house snapshot works even before code passes ./house check or ./house submit
  const snapOut = JSON.parse(cli("snapshot"));
  expect(snapOut.file).toBe("outputs/wip-snapshot.json");
  const wipDraft = JSON.parse(await readFile(join(root, "outputs/wip-snapshot.json"), "utf8"));
  expect(wipDraft.sourceFiles.map((file: { path: string }) => file.path)).toEqual(["context.ts", "game.ts", "presentation.ts", "rules.ts"]);
  await writeFile(source, counter);
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "tests", "sample.json"), JSON.stringify(scenario));
  expect(JSON.parse(cli("check")).next.actorId).toBe("p1");
  expect(JSON.parse(cli("probe", "initialize")).state).toEqual({ tokens: 2 });
  expect(JSON.parse(cli("test")).passed[0].next).toBe("terminal");
  expect(JSON.parse(cli("scenes", "tests/sample.json"))).toMatchObject([
    { scene: { kind: "rules" } }, { scene: { kind: "play" } },
    { scene: { kind: "results" }, result: { orderedPlayerIds: ["p1", "p2"] } },
  ]);
  const example = { request: { kind: "play", observation: { tokens: 0 }, events: [] } };
  await writeFile(join(root, "example.json"), JSON.stringify(example));
  expect(JSON.parse(cli("example"))).toEqual([{ scene: { kind: "play", title: "Count", action: "Take" } }]);
  await writeFile(join(root, "example.json"), JSON.stringify({ request: { ...example.request, observation: {} } }));
  expect(() => cli("example")).toThrow("Invalid present input");
  await writeFile(join(root, "bin/preview.js"), "console.log(process.argv.slice(2).join(' '))");
  expect(cli("preview", "scene.json", "frame.png").trim()).toBe("scene.json frame.png");
  cli("submit");
  const draft = JSON.parse(await readFile(join(root, "outputs/draft.json"), "utf8"));
  expect(Object.keys(draft).sort()).toEqual(["entries", "sourceFiles"]);
  expect(draft.sourceFiles.map((file: { path: string }) => file.path)).toEqual(["context.ts", "game.ts", "presentation.ts", "rules.ts"]);
}, 60_000);

test("in-memory scenarios catch replay divergence, false claims and malformed moves", async () => {
  const other = await mkdtemp(join(root, "fork-"));
  await writeFile(join(other, "brief.json"), JSON.stringify(brief));
  await scaffoldWorkspace(other);
  const entry = join(other, "source/game.ts");
  await writeFile(entry, counter);
  const workspace = await openWorkspace(other);
  expect(workspace.initialize.roster).toEqual(["p1", "p2"]);
  await expect(runScenario(workspace, { steps: [], expect: [{ path: ["next", "kind"], equals: "terminal" }] })).rejects.toThrow("decision");
  await expect(runScenario(workspace, { steps: [{ action: { kind: "pass" } }] })).rejects.toThrow("Invalid action");
  await expect(runScenario(workspace, { steps: [{ reject: {} }] })).rejects.toThrow("Invalid propose input");
  await writeFile(entry, counter.replace("events.at(-1)", "events[0]"));
  await expect(runScenario(await openWorkspace(other), scenario)).rejects.toThrow("Replay diverged");
  await writeFile(entry, 'import fs from "node:fs";');
  await expect(openWorkspace(other)).rejects.toThrow("External import denied");
}, 30_000);

test("the offline SDK previews Mingle, scopes lookups and completes the phase without scheduling players", async () => {
  const other = await mkdtemp(join(root, "mingle-"));
  const peek = { id: "peek", label: "Peek", inputSchema: '{"type":"object","properties":{},"required":[],"additionalProperties":false}' };
  const policy = { kind: "mingle", id: "talk", maxOccurrences: 1, start: "shared", maxActions: 6, totalBytes: 640, messageBytes: 320, tools: [peek] };
  await writeFile(join(other, "brief.json"), JSON.stringify({ ...brief, design: { ...brief.design, communication: [policy] } }));
  await scaffoldWorkspace(other);
  await writeFile(join(other, "source/game.ts"), counter
    .replace('state.tokens ? {kind:"decision"', 'state.tokens === 2 ? {kind:"mingle",phaseId:"talk1",policyId:"talk",eligible:["p1","p2"]} : state.tokens ? {kind:"decision"')
    .replace('if (command.actorId !== "p1")', 'if (command.kind === "communication_completed" && command.phaseId === "talk1") return {state:{tokens:1},events:[{tokens:1}]}; if (command.actorId !== "p1")'));
  const workspace = await openWorkspace(other);
  const check = { lookup: "peek", input: {} };
  const opening = await runScenario(workspace, { audience: { kind: "seat", playerId: "p2" }, steps: [check] });
  expect(opening.next.kind).toBe("mingle");
  expect(opening.lookups).toEqual([{ data: { tokens: -1 } }]);
  expect(opening.scenes.at(-1)?.speech).toMatchObject({ channelKind: "group", participants: ["p1", "p2"], speakerId: "p2" });
  await expect(runScenario(workspace, { steps: [check, check, check] })).rejects.toThrow("two read-only checks");
  await expect(runScenario(workspace, { steps: [{ lookup: "private", input: {} }] })).rejects.toThrow("Unavailable lookup");
  const complete = await runScenario(workspace, { steps: [{ advance: true }, { action }] });
  expect(complete.events).toEqual([{ tokens: 2 }, { tokens: 1 }, { tokens: 0 }]);
  expect(complete.next.kind).toBe("terminal");
  const game = join(other, "source/game.ts");
  await writeFile(game, (await readFile(game, "utf8")).replace("lookup: ({observation}) => ({data:observation}),", ""));
  await expect(runScenario(await openWorkspace(other), { steps: [] })).rejects.toThrow("lookup contract");
}, 30_000);
