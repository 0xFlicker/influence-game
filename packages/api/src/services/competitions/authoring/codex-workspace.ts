import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import type { SceneRecipe, SceneSpeech, SceneResult } from "@influence/engine/competitions/scene";
import { sdk } from "../../../competition-sandbox/sdk";
import { sdkTypesJson } from "../../../competition-sandbox/sdk-types";
import { buildTrustedPuzzlerRenderer } from "../../puzzler/renderer-build";
import { readCompetitionBackground, resolveCompetitionBackground } from "./background";
import { decodeDraft, type AuthorBrief, type SourceDraft } from "./author-contract";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";
import skill from "../../../competition-authoring/skills/build-house-competition/SKILL.md" with { type: "text" };
import contract from "../../../competition-authoring/skills/build-house-competition/references/package-contract.md" with { type: "text" };
import presentation from "../../../competition-authoring/skills/build-house-competition/references/presentation-components.md" with { type: "text" };
import scenarios from "../../../competition-authoring/skills/build-house-competition/references/scenarios.md" with { type: "text" };

const skillPath = ".agents/skills/build-house-competition/";
const compile = promisify(execFile);

// Compile only trusted repository entries. Each build runs with its own resolver so
// the browser renderer's alias plugin cannot change the CLI's React dependencies.
export async function buildCodexKit(root: string, renderer: Uint8Array) {
  async function bundle(entry: string) {
    // This is trusted build output. Drain the bundle directly from the child
    // instead of buffering multi-megabyte JavaScript through an extra shell.
    const { stdout } = await compile(process.execPath, ["build", join(root, entry), "--target=bun", "--production"],
      { encoding: "buffer", maxBuffer: Infinity, timeout: 60_000 });
    return stdout;
  }
  const house = await bundle("packages/api/src/competition-authoring/workbench/cli.ts");
  const preview = await bundle("packages/web/src/components/games/puzzler/preview.ts");
  return zipSync({
    house: strToU8('#!/bin/sh\nexec bun /workspace/bin/house.js "$@"\n'),
    "bin/house.js": house,
    "bin/preview.js": preview,
    "bin/puzzler/renderer.js": renderer,
    "bin/puzzler/sdk.js": strToU8(sdk),
    "bin/puzzler/sdk-types.json": strToU8(sdkTypesJson),
    [skillPath + "SKILL.md"]: strToU8(skill),
    [skillPath + "references/package-contract.md"]: strToU8(contract),
    [skillPath + "references/presentation-components.md"]: strToU8(presentation),
    [skillPath + "references/scenarios.md"]: strToU8(scenarios),
  });
}

export interface WorkspaceRoomInfo {
  id: string;
  label: string;
  purpose: string;
}

export function buildWorkOrder({ brief, seatCount, outcome, backgroundId }: AuthorBrief, design: CompetitionDesign,
  { examples }: Pick<CompetitionDesignAudit, "examples">, base?: SourceDraft, rooms?: readonly WorkspaceRoomInfo[]): Record<string, Uint8Array> {
  return {
    "brief.json": strToU8(JSON.stringify({
      brief, seatCount, outcome, backgroundId, design, examples,
      ...(rooms && rooms.length > 0 ? { rooms } : {}),
    }, null, 2)),
    ...(base && editableDraftFiles(base)),
  };
}

/** No provider receipts, sealed independent checks or workspace files are copied. */
export function editableDraftFiles(draft: SourceDraft, prefix: "" | "reference/" = "") {
  const { entries, sourceFiles } = decodeDraft({ entries: draft.entries, sourceFiles: draft.sourceFiles });
  const files: Record<string, Uint8Array> = {};
  files[prefix + "package.json"] = strToU8(JSON.stringify({ version: 1, entries }, null, 2));
  for (const { path, content } of sourceFiles) files[prefix + "source/" + path] = strToU8(content);
  return files;
}

export interface PresenterExample {
  momentId?: string;
  ordinal?: number;
  label?: string;
  note?: string;
  markupImagePath?: string;
  request: { kind: SceneRecipe["kind"]; observation: unknown; events: unknown[] };
  previousScene: SceneRecipe;
  speech?: SceneSpeech;
  result?: SceneResult;
}

export interface PresenterMatchReview {
  audience: "combined" | "public";
  totalMoments: number;
  generalFeedback?: string;
  progression: Array<{
    ordinal: number;
    momentId: string;
    kind: SceneRecipe["kind"];
    actorId?: string;
    action?: string;
    title: string;
    annotated: boolean;
    includedInExamples: boolean;
  }>;
  annotations: Array<{
    index: number;
    momentId: string;
    ordinal: number;
    label: string;
    note: string;
    markupImagePath?: string;
  }>;
  examples: PresenterExample[];
}

export interface WorkspaceBinaryFile {
  path: string;
  bytes: Uint8Array;
}

export async function workspaceFiles(root: string, input: AuthorBrief, design: CompetitionDesign, audit: Pick<CompetitionDesignAudit, "examples">,
  base?: SourceDraft, extras: {
    example?: PresenterExample;
    matchReview?: PresenterMatchReview;
    extraBinaryFiles?: readonly WorkspaceBinaryFile[];
    reference?: SourceDraft;
    rooms?: readonly WorkspaceRoomInfo[];
    backgroundOverride?: { bytes: Uint8Array; extension: string };
  } = {}) {
  const kit = import.meta.path.endsWith(".js")
    ? await Bun.file(join(root, "author.zip")).bytes()
    : await buildCodexKit(root, (await buildTrustedPuzzlerRenderer(root)).bytes);
  const selection = resolveCompetitionBackground(input.backgroundId);
  const { bytes } = await readCompetitionBackground(root, input.backgroundId);
  // Align generated room bytes to the exact image format `./house preview` reads for `brief.backgroundId`.
  const plateBytes = extras.backgroundOverride
    ? (extras.backgroundOverride.extension === selection.extension
      ? extras.backgroundOverride.bytes
      : new Uint8Array(await sharp(extras.backgroundOverride.bytes).toFormat(selection.format).toBuffer()))
    : bytes;
  const binaryEntries: Record<string, [Uint8Array, { level: 0 }]> = {};
  for (const file of extras.extraBinaryFiles ?? []) {
    binaryEntries[file.path] = [file.bytes, { level: 0 }];
  }
  const project = zipSync({
    ...buildWorkOrder(input, design, audit, base, extras.rooms),
    ...(extras.example && { "example.json": strToU8(JSON.stringify(extras.example, null, 2)) }),
    ...(extras.matchReview && { "match-review.json": strToU8(JSON.stringify(extras.matchReview, null, 2)) }),
    ...(extras.matchReview && extras.matchReview.annotations.length > 0 && {
      "annotations/manifest.json": strToU8(JSON.stringify({
        generalFeedback: extras.matchReview.generalFeedback ?? "",
        annotations: extras.matchReview.annotations,
      }, null, 2)),
    }),
    ...binaryEntries,
    ...(extras.reference && editableDraftFiles(extras.reference, "reference/")),
    ["bin/puzzler/background." + selection.extension]: [plateBytes, { level: 0 }],
  });
  const inline = (name: string, contents: Uint8Array) => ({
    type: "inline" as const, path: "/workspace/" + name, data: Buffer.from(contents).toString("base64"),
  });
  return [inline("author.zip", kit), inline("game.zip", project)];
}
