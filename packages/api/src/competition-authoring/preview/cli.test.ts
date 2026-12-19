import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { SceneResult, SceneSpeech } from "@influence/engine/competitions/scene";
import { buildTrustedPuzzlerRenderer } from "../../services/puzzler/renderer-build";
import { detectPreviewImageMime, previewSource, type RenderFrame } from "./cli";

const brief = { seatCount: 4, backgroundId: defaultCompetitionBackgroundId, outcome: { kind: "selection", direction: "top", count: 2 } } as const;
const conversation = { kind: "conversation", title: "Bargaining" };

test("offline samples fill missing cast context and preserve supplied speech and results", () => {
  const speech: SceneSpeech = {
    speakerId: "p2", previousSpeakerId: "p4", participants: ["p2", "p4"], channelKind: "whisper",
    text: "Shall we agree?", addressedPlayerId: "p4", replyToPlayerId: null,
  };
  const result: SceneResult = { orderedPlayerIds: ["p4", "p3", "p2", "p1"], outcome: { kind: "selection", playerIds: ["p3", "p4"] } };
  const { moments } = previewSource([conversation, { scene: conversation, speech },
    { kind: "results", title: "Final" }, { scene: { kind: "results", title: "Final" }, result }], brief, "");
  expect(moments[0]?.speech?.participants).toEqual(["p1", "p2", "p3", "p4"]);
  expect(moments[1]?.speech).toEqual(speech);
  expect(moments[2]?.result?.outcome).toEqual({ kind: "selection", playerIds: ["p1", "p2"] });
  expect(moments[3]?.result).toEqual(result);
  expect(() => previewSource({ scene: conversation, speech: { ...speech, speakerId: "p1" } }, brief, "")).toThrow("participants");
  expect(() => previewSource({ ...conversation, backgroundAssetId: "some-other-room" }, brief, "")).toThrow("background");
  expect(() => previewSource([], brief, "")).toThrow("no scenes");

  // Declared custom rooms in brief.rooms are accepted while undeclared rooms remain rejected
  const briefWithRooms = {
    ...brief,
    rooms: [{ id: "main_arena" }, { id: "side_lounge" }, { id: "whisper_alcove" }],
  };
  const customRooms = previewSource([
    { kind: "play", title: "Play", action: "Move", backgroundAssetId: "main_arena" },
    { ...conversation, backgroundAssetId: "side_lounge" },
    { ...conversation, backgroundAssetId: "whisper_alcove" },
  ], briefWithRooms, "");
  expect(customRooms.moments).toHaveLength(3);
  expect(() => previewSource({ ...conversation, backgroundAssetId: "undeclared_room" }, briefWithRooms, "")).toThrow("background");

  // Magic-byte MIME detection aligns data URLs with actual image bytes
  expect(detectPreviewImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/jpeg")).toBe("image/png");
  expect(detectPreviewImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "image/png")).toBe("image/jpeg");
  expect(detectPreviewImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), "image/jpeg")).toBe("image/webp");
  expect(detectPreviewImageMime(new Uint8Array([1, 2, 3]), "image/jpeg")).toBe("image/jpeg");
});

test("relocatable preview command samples and paginates through the actual House renderer offline", async () => {
  const root = resolve(import.meta.dir, "../../../../..");
  const directory = await mkdtemp(join(tmpdir(), "house-preview-test-"));
  try {
    const renderer = await buildTrustedPuzzlerRenderer(root);
    await Bun.write(join(directory, "puzzler", "renderer.js"), renderer.bytes);
    const entry = join(directory, "preview.js");
    execFileSync(process.execPath, ["build", "packages/web/src/components/games/puzzler/preview.ts",
      "--target=bun", "--production", "--outfile=" + entry], { cwd: root });
    const { renderFrame }: { renderFrame: RenderFrame } = await import(pathToFileURL(entry).href);
    const source = previewSource([
      { kind: "rules", title: "<script>alert(1)</script>", rules: ["Look closely. ".repeat(140)] },
      { kind: "play", title: "Play", actorId: "p3", action: "Build", main: { kind: "grid", width: 4, height: 4, cells: [] } },
      conversation, { kind: "results", title: "Done" },
    ], brief, "data:image/jpeg;base64,");
    const first = renderFrame(source, 390, 844, 1);
    expect(first.pages).toBeGreaterThan(4);
    expect(first.html).toContain("&lt;script&gt;");
    expect(first.html).not.toContain("<script>");
    expect(first.html).toContain("default-src 'none'");
    expect(first.html).toContain("data:font/woff2;base64,");
    expect(first.html).toContain("data-scene-background");
    const last = renderFrame(source, 390, 844, first.pages);
    expect(last.html).toContain('data-scene-kind="results"');
    expect(last.momentId).toBe("preview-4");
    expect(renderFrame(source, 390, 844, 1)).toEqual(first);
    expect(() => renderFrame(source, 390, 844, first.pages + 1)).toThrow("Choose a page");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
