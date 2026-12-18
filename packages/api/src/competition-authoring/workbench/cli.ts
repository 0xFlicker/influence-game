import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SceneRecipe } from "@influence/engine/competitions/scene";
import type { PresenterExample, PresenterMatchReview } from "../../services/competitions/authoring/codex-workspace";
import { sdkReferences } from "./sdk-macro" with { type: "macro" };
import { openWorkspace, operationName, readWorkspaceDraft, scaffoldWorkspace } from "./workspace";
import { previewScene, runScenario } from "./scenario";

const sdk = sdkReferences();
const help = `Run from the directory containing brief.json.
  house init                                    Scaffold a fresh source tree
  house sdk [module]                            List or read trusted SDK code
  house check                                   Compile and verify the opening
  house schema <operation>                      Inspect the compiled contract
  house probe <operation> [input.json|-]        Run one operation in QuickJS
  house test [scenario.json ...]                Run scenarios, default tests/*.json
  house inspect <scenario.json|->               Print a scenario's state, next step, prompt and scenes
  house scenes [scenario.json|-]                Print the ordered preview scenes
  house review                                  List match progression, operator annotations and example IDs
  house example [id|index|all]                  Present one or all match-review moments in a presentation edit
  house preview scenes.json picture.png [width] [height] [page]
  house snapshot                                Save editable sources to outputs/wip-snapshot.json (no check required)
  house submit                                  Check and write outputs/draft.json
See .agents/skills/build-house-competition/SKILL.md for examples.`;

async function readJson(path: string) {
  const text = path === "-" ? await Bun.stdin.text() : await readFile(path, "utf8");
  try { return JSON.parse(text) as unknown; }
  catch (error) { throw new Error(`Invalid JSON in ${path}: ${error}`, { cause: error }); }
}

async function command([name, ...args]: string[]) {
  const root = process.cwd();
  const [first, second] = args;
  if (!name || name === "help" || name === "--help") return help;
  if (name === "init") return scaffoldWorkspace(root);
  if (name === "sdk") {
    if (!first) return Object.keys(sdk);
    if (!Object.hasOwn(sdk, first)) throw new Error("Unknown SDK module. Run house sdk to list available modules.");
    return sdk[first];
  }
  if (name === "preview") {
    const preview = Bun.spawn([process.execPath, join(import.meta.dir, "preview.js"), ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await preview.exited;
    return;
  }
  if (name === "snapshot") {
    const draft = await readWorkspaceDraft(root);
    await mkdir("outputs", { recursive: true });
    await writeFile("outputs/wip-snapshot.tmp", JSON.stringify(draft));
    await rename("outputs/wip-snapshot.tmp", "outputs/wip-snapshot.json");
    return { file: "outputs/wip-snapshot.json", sources: draft.sourceFiles.map(file => file.path) };
  }
  if (name === "review") {
    const review = await readJson("match-review.json") as PresenterMatchReview;
    return {
      audience: review.audience,
      totalMoments: review.totalMoments,
      generalFeedback: review.generalFeedback,
      annotations: review.annotations,
      examples: review.examples.map((ex, i) => ({
        index: i + 1,
        momentId: ex.momentId,
        ordinal: ex.ordinal,
        label: ex.label,
        kind: ex.request.kind,
        note: ex.note,
        markupImagePath: ex.markupImagePath,
      })),
      progression: review.progression,
    };
  }
  const workspace = await openWorkspace(root);
  if (name === "example") {
    const selectExamples = async (): Promise<PresenterExample[]> => {
      try {
        const review = await readJson("match-review.json") as PresenterMatchReview;
        if (review.examples?.length) {
          if (!first) return [review.examples[0]!];
          if (first === "all") return review.examples;
          if (first === "annotated") {
            const annotated = review.examples.filter(ex => Boolean(ex.note || ex.markupImagePath));
            return annotated.length ? annotated : [review.examples[0]!];
          }
          const byId = review.examples.find(ex => ex.momentId === first);
          if (byId) return [byId];
          const numeric = Number(first);
          if (Number.isInteger(numeric) && numeric >= 1 && numeric <= review.examples.length) {
            return [review.examples[numeric - 1]!];
          }
          throw new Error(`Unknown example ${JSON.stringify(first)}. Run ./house review to list available examples.`);
        }
      } catch (error) {
        if (first && !(error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT")) {
          throw error;
        }
      }
      return [await readJson("example.json") as PresenterExample];
    };
    const targets = await selectExamples();
    const out = [];
    for (const { request, speech, result } of targets) {
      const scenes = await workspace.invoke<SceneRecipe[]>("present", request);
      for (const scene of scenes) out.push(previewScene(workspace, scene, speech, result));
    }
    return out;
  }
  if (name === "submit") {
    await runScenario(workspace, { steps: [] });
    await mkdir("outputs", { recursive: true });
    await writeFile("outputs/draft.tmp", JSON.stringify(workspace.draft));
    await rename("outputs/draft.tmp", "outputs/draft.json");
    return { file: "outputs/draft.json", sources: workspace.draft.sourceFiles.map(file => file.path) };
  }
  if (name === "schema") return workspace.contracts[operationName(first)];
  if (name === "probe") {
    const operation = operationName(first);
    const body = second ? await readJson(second) : {};
    if (operation === "initialize") {
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object for initialize");
      return workspace.invoke(operation, { seed: "sample", ...body, ...workspace.initialize });
    }
    return workspace.invoke(operation, body);
  }
  if (name === "check" || name === "scenes" || name === "inspect") {
    if (name === "inspect" && !first) throw new Error("Supply a scenario file or - for stdin");
    const sample = await runScenario(workspace, first ? await readJson(first) : { steps: [] });
    if (name === "scenes") return sample.scenes;
    if (name === "inspect") return sample;
    return { ok: true, next: sample.next, scenes: sample.scenes.map(item => item.scene.kind) };
  }
  if (name === "test") {
    const paths = args.length ? args : (await readdir("tests")).filter(p => p.endsWith(".json")).sort().map(p => join("tests", p));
    if (!paths.length) throw new Error("No scenario files in tests/");
    const passed = [];
    for (const path of paths) {
      try {
        const input = await readJson(path);
        const sample = await runScenario(workspace, input);
        passed.push({ path, next: sample.next.kind, scenes: sample.scenes.length, result: sample.result });
      } catch (error) { throw new Error(`${path}: ${error}`, { cause: error }); }
    }
    return { passed };
  }
  throw new Error(help);
}

try {
  const result = await command(process.argv.slice(2));
  if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
