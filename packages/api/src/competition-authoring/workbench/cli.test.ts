import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureDesign } from "../../services/competitions/authoring/test-fixtures";
import { openWorkspace, scaffoldWorkspace } from "./workspace";
import { runScenario } from "./scenario";

const root = await mkdtemp(join(tmpdir(), "puzzler-workbench-"));
const script = join(root, "bin", "house.js");
const source = join(root, "source", "game.ts");
const brief = { design: fixtureDesign, outcome: { kind: "selection", direction: "bottom", count: 1 }, seatCount: 2, backgroundId: "room" };

beforeAll(async () => {
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "cli.ts")], target: "bun" });
  if (!build.success) throw new AggregateError(build.logs, "Failed to bundle the author workbench");
  await mkdir(join(root, "bin"));
  await Bun.write(script, build.outputs[0]!);
  await writeFile(join(root, "brief.json"), JSON.stringify(brief));
});
afterAll(async () => rm(root, { recursive: true, force: true }));

function cli(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, script, ...args], { cwd: root, env: {}, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
}

// A test-only counter exercises the host contract without loading a real game or a database.
const counter = `
import { packageOperations } from "./competitions/package-contract";
import { CompetitionRuntimeError } from "./competitions/protocol";
import { objectSchema } from "./competitions/schemas";
const number = {type:"integer"};
const state = objectSchema({tokens:number});
const action = objectSchema({kind:{const:"take"}});
const empty = objectSchema({});
export const modules = packageOperations({
  configSchema:objectSchema({tokenValue:number}), stateSchema:state, observationSchema:state,
  eventSchema:state, actionSchema:action, automaticSchema:{type:"null"},
  lookupInputSchema:empty, lookupResultSchema:state,
  implement: {
    initialize: ({config}) => ({state:{tokens:config.tokenValue},events:[{tokens:config.tokenValue}]}),
    next: ({state}) => state.tokens ? {kind:"decision",actorId:"p1",opportunityId:"turn",instructions:"Take",actionSchema:action,
      tools:[{id:"peek",label:"Peek",inputSchema:empty}]} : {kind:"terminal"},
    propose: ({command}) => {
      if (command.actorId !== "p1") throw new CompetitionRuntimeError("invalid_action", "Wrong actor");
      return {state:{tokens:0},events:[{tokens:0}]};
    },
    replay: ({events}) => ({state:events.at(-1)}),
    observe: ({state,audience}) => ({observation: audience.playerId === "p2" ? {tokens:-1} : state}),
    context: ({actorId}) => ({system:"Take",user:actorId,compactableHistory:[]}),
    lookup: ({observation}) => ({data:observation}),
    present: ({kind}) => [{kind,title:"Count",...(kind==="play"?{action:"Take"}:kind==="rules"?{rules:["Take"]}:{})}],
    result: () => ({orderedPlayerIds:["p1","p2"]})
  }
});
`;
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
