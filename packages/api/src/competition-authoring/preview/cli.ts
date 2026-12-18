import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { competitionBackgrounds } from "@influence/engine/competitions/backgrounds";
import { competitionRoster, competitionSeatCount } from "@influence/engine/competitions/manifest";
import { resultFromRanking, type OutcomeRequirement } from "@influence/engine/competitions/result";
import { validateSceneMoment, validateSceneRecipe } from "@influence/engine/competitions/scene";
import { validateValue } from "@influence/engine/competitions/schemas";

type PreviewBrief = {
  seatCount: number;
  backgroundId: string;
  outcome: OutcomeRequirement;
  rooms?: readonly { id: string }[];
};

export function detectPreviewImageMime(bytes: Uint8Array, fallback: string): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return fallback;
}

/** The workbench supplies example dialogue and standings. Raw 'present' output
 * can also be inspected directly, with a sample lobby or roster order. */
export function previewSource(input: unknown, brief: PreviewBrief, backgroundUrl: string) {
  const count = validateValue<number>(competitionSeatCount, brief.seatCount, "seat count");
  const roster = competitionRoster(count);
  const seats = roster.map((id, i) => {
    const name = "Player " + (i + 1);
    const portrait = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#383143"/><text x="50" y="63" fill="white" font-family="sans-serif" font-size="38" text-anchor="middle">${i + 1}</text></svg>`;
    return { id, name, avatarUrl: "data:image/svg+xml;base64," + Buffer.from(portrait).toString("base64"), fullBodyReferenceUrl: null };
  });
  const sceneList: unknown[] = Array.isArray(input) ? input : [input];
  if (sceneList.length === 0) throw new Error("The presentation returned no scenes for this moment");
  const assetId = "spatial_background";
  const declaredRoomIds = (brief.rooms ?? [])
    .map(room => (room && typeof room.id === "string" ? room.id : ""))
    .filter(Boolean);
  const allowedAssetIds = Array.from(new Set([assetId, brief.backgroundId, ...declaredRoomIds]));
  const moments = sceneList.map((entry, i) => {
    const wrapper = entry && typeof entry === "object" && "scene" in entry ? entry : { scene: entry };
    const recipe = validateSceneRecipe(wrapper.scene, roster, allowedAssetIds);
    const moment: Record<string, unknown> = { ...wrapper, scene: { ...recipe, backgroundAssetId: assetId }, id: "preview-" + (i + 1), ordinal: i + 1 };
    if (recipe.kind === "conversation" && !("speech" in wrapper)) {
      moment.speech = {
        speakerId: roster[0], previousSpeakerId: null, channelKind: "lobby", participants: roster,
        text: "What should our next move be? I have a proposal for the group.", addressedPlayerId: null, replyToPlayerId: null,
      };
    }
    if (recipe.kind === "results" && !("result" in wrapper)) {
      moment.result = { orderedPlayerIds: roster, outcome: resultFromRanking(roster, roster, brief.outcome) };
    }
    return validateSceneMoment(moment, roster, [assetId]);
  });
  return { seats, moments, assets: [{ id: assetId, url: backgroundUrl }] };
}

export interface PreviewFrame { html: string; pages: number; momentId: string }
export type RenderFrame = (source: ReturnType<typeof previewSource>, width: number, height: number, page: number) => PreviewFrame;

function integer(value: string, name: string, minimum: number, maximum: number) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < minimum || n > maximum) throw new Error(`Invalid ${name}. Use an integer between ${minimum} and ${maximum}`);
  return n;
}

/** Chromium sees only static markup with embedded media and fonts. Never give
 * it a plugin path, source, storage URL, network access or a browser profile. */
async function screenshot(html: string, width: number, height: number, destination: string) {
  const directory = await mkdtemp(join(dirname(destination), ".house-picture-"));
  try {
    const input = join(directory, "frame.html");
    const output = join(directory, "frame.png");
    await writeFile(input, html);
    const browser = process.env.PUZZLER_PREVIEW_BROWSER || "chromium-headless-shell";
    const headlessFlag = browser.includes("headless-shell") ? "--headless" : "--headless=new";
    execFileSync(browser, [
      headlessFlag, "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-background-networking",
      "--hide-scrollbars", "--force-device-scale-factor=1", "--virtual-time-budget=1000",
      "--user-data-dir=" + join(directory, "profile"), "--window-size=" + width + "," + height,
      "--screenshot=" + output, pathToFileURL(input).href,
    ], { cwd: directory, env: { PATH: process.env.PATH, HOME: directory, NODE_ENV: "production" }, timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] });
    const bytes = await readFile(output);
    if (bytes.length < 24 || bytes.readUInt32BE() !== 0x89504e47 || bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height) {
      throw new Error("Chromium did not return a PNG at the requested size");
    }
    await rename(output, destination);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function preview(args: string[], assets: string, render: RenderFrame) {
  const [input, output, w = "1280", h = "720", p = "1"] = args;
  if (!input || !output?.endsWith(".png") || args.length > 5) {
    throw new Error("Usage: house preview scenes.json picture.png [width] [height] [page]");
  }
  const width = integer(w, "width", 240, 2560);
  const height = integer(h, "height", 200, 2560);
  const page = integer(p, "page", 1, Number.MAX_SAFE_INTEGER);
  const brief: PreviewBrief = JSON.parse(await readFile("brief.json", "utf8"));
  const room = competitionBackgrounds.find(x => x.id === brief.backgroundId);
  if (!room) throw new Error("Unknown House room background");
  const plate = await readFile(join(assets, "background." + room.extension));
  const workspace = await realpath(".");
  const sourcePath = await realpath(input);
  const outputDirectory = await realpath(dirname(output));
  if (!sourcePath.startsWith(workspace + "/") || !(outputDirectory + "/").startsWith(workspace + "/")) {
    throw new Error("Use files in the authoring workspace");
  }
  const mimeType = detectPreviewImageMime(plate, room.mimeType);
  const source = previewSource(JSON.parse(await readFile(sourcePath, "utf8")), brief,
    "data:" + mimeType + ";base64," + plate.toString("base64"));
  const frame = render(source, width, height, page);
  const file = join(outputDirectory, basename(output));
  await screenshot(frame.html, width, height, file);
  console.log(JSON.stringify({ file, width, height, page, pages: frame.pages, moment: frame.momentId, sampleCast: true }));
}
