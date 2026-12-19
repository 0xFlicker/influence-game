import { expect, test } from "bun:test";
import { layoutSoloPresentation } from "../app/games/[slug]/components/solo-presentation-layout";
import type {SceneFrame} from "../app/games/[slug]/components/visual-scene-layout";
const overlaps = (a: SceneFrame, b: SceneFrame) => a.left < b.left+b.width && b.left < a.left+a.width && a.top < b.top+b.height && b.top < a.top+a.height;
for (const [width,height] of [[3440,1440],[2560,1080],[1280,800],[390,844],[844,390],[590,280]]) {
    test(`full-body speaker stays centered with head-anchored speech inside viewport: ${width}x${height}`, () => {
      const layout = layoutSoloPresentation(width!,height!,1024,1536,true,110,308,{x:.4,y:.85,width:.15,height:.12});
      const boxes = [layout.image,layout.bubble];
      for (const box of boxes) {
        expect(box.width).toBeGreaterThan(0); expect(box.height).toBeGreaterThan(0);
        expect(box.left).toBeGreaterThanOrEqual(0); expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.left+box.width).toBeLessThanOrEqual(width!);
        expect(box.top+box.height).toBeLessThanOrEqual(height!-110);
      }
      // Speaker stands horizontally centered and speech never obscures their face.
      expect(layout.image.left + layout.image.width / 2).toBeCloseTo(width! / 2);
      expect(overlaps(layout.headFrame, layout.bubble)).toBe(false);
      if (layout.beside) {
        expect(layout.bubble.left - (layout.headFrame.left + layout.headFrame.width)).toBeCloseTo(14);
      } else {
        expect(overlaps(layout.image, layout.bubble)).toBe(false);
      }
      expect(layout.image.width/layout.image.height).toBeCloseTo(2/3);
    });
}
test(`ultrawide keeps speaker centered with speech anchored right beside their head`, () => {
  const {image, bubble, headFrame} = layoutSoloPresentation(3440, 1440, 1024, 1536, true, 110, 308, undefined);
  expect(image.left + image.width / 2).toBeCloseTo(3440 / 2);
  expect(bubble.left - (headFrame.left + headFrame.width)).toBeCloseTo(14);
  expect(bubble.width).toBeLessThanOrEqual(620);
  expect(overlaps(headFrame, bubble)).toBe(false);
});
test("side-by-side mode preserves a separate non-overlapping right-hand column for FormatMenuStage", () => {
  const {image, bubble} = layoutSoloPresentation(1280, 720, 1024, 1536, true, 0, 440, undefined, true, false, 0, "side-by-side");
  expect(overlaps(image, bubble)).toBe(false);
  expect(bubble.left - (image.left + image.width)).toBeCloseTo(20);
});
test("full-body introduction speech connects at the saved head instead of the torso", () => {
  const head = {x:.4,y:.04,width:.2,height:.16};
  const layout = layoutSoloPresentation(1920,1080,1024,1536,true,0,440,head);
  const headY = layout.image.top + layout.image.height * (head.y + head.height / 2);
  expect(layout.beside).toBe(true);
  expect(layout.image.left + layout.image.width / 2).toBeCloseTo(1920 / 2);
  expect(layout.bubble.left - (layout.headFrame.left + layout.headFrame.width)).toBeCloseTo(14);
  expect(layout.bubble.top + layout.tailTop).toBeCloseTo(headY);
  expect(layout.bubble.top).toBeLessThan(layout.image.top + layout.image.height * .2);
});
test("silent ballots keep their whole character above the ledger", () => {
  const {image} = layoutSoloPresentation(390,640,1024,1536,true,180,308,undefined,false);
  expect(image.top+image.height).toBeLessThanOrEqual(460);
  expect(image.left+image.width/2).toBeCloseTo(195);
});

test("landscape portrait fallback centers a substantial portrait next to readable speech", () => {
  const { image, bubble, beside } = layoutSoloPresentation(844, 390, 512, 512, false, 140, 220);
  expect(beside).toBe(true);
  expect(image.height).toBeGreaterThan(150);
  expect(bubble.left).toBeGreaterThan(image.left + image.width);
  expect(bubble.top + bubble.height).toBeLessThanOrEqual(250);
  expect(bubble.height).toBeGreaterThan(110);
});

test("a short embedded vote stage keeps a whole speech line above its ledger", () => {
  const { image, bubble, beside } = layoutSoloPresentation(590, 280, 512, 512, false, 110, 120);
  expect(beside).toBe(true);
  expect(image.height).toBeGreaterThan(100);
  expect(bubble.left).toBeGreaterThan(image.left + image.width);
  // Padding, the single-line caption, and the page indicator reserve 84px.
  expect(bubble.height - 84).toBeGreaterThanOrEqual(29);
  expect(bubble.top + bubble.height).toBeLessThanOrEqual(280 - 110);
  expect(bubble.left + bubble.width).toBeLessThanOrEqual(590 - 12);
});

for (const fullBody of [false,true]) test(`narrow ballot reserves a readable line with a role label (full body: ${fullBody})`, () => {
  const {image,bubble} = layoutSoloPresentation(320,455,1024,1536,fullBody,150,440);
  expect(bubble.height).toBeGreaterThanOrEqual(136);
  expect(image.height).toBeGreaterThan(24);
  expect(overlaps(image,bubble)).toBe(false);
  expect(bubble.top + bubble.height).toBeLessThanOrEqual(305);
});

test("mobile portraits and their paged speech are centered above fullscreen controls", () => {
  const { image, bubble, beside } = layoutSoloPresentation(390, 844, 512, 512, false, 140, 1400);
  expect(beside).toBe(false);
  expect(image.height).toBeGreaterThan(250);
  expect(image.top).toBeGreaterThan(12);
  expect(bubble.top).toBeGreaterThan(image.top + image.height);
  expect(bubble.top + bubble.height).toBeLessThanOrEqual(704);
});

test("a lone wolf keeps substantial full-body art beside head-anchored speech in a short narrow player", () => {
  const {image,bubble,beside,headFrame} = layoutSoloPresentation(360,207,1024,1536,true,0,440,undefined,true,true);
  expect(beside).toBe(true);
  expect(image.height).toBeGreaterThan(150);
  expect(bubble.height).toBeGreaterThan(150);
  expect(bubble.width).toBeGreaterThanOrEqual(160);
  expect(overlaps(headFrame,bubble)).toBe(false);
  expect(bubble.left - (headFrame.left + headFrame.width)).toBeCloseTo(14);
  for (const box of [image,bubble]) {
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.left+box.width).toBeLessThanOrEqual(360);
    expect(box.top+box.height).toBeLessThanOrEqual(207);
  }
});

test("narrow full-body layouts stand the player centered on the floor with the speech bubble above their head", () => {
  for (const [width, height] of [[390, 700], [390, 844], [320, 455]]) {
    const layout = layoutSoloPresentation(width!, height!, 1024, 1536, true, 0, 440);
    expect(layout.beside).toBe(false);
    expect(layout.above).toBe(true);
    expect(layout.image.left + layout.image.width / 2).toBeCloseTo(width! / 2);
    expect(layout.image.top + layout.image.height).toBeGreaterThanOrEqual(height! - 8);
    expect(layout.image.top + layout.image.height).toBeLessThanOrEqual(height!);
    expect(layout.bubble.top + layout.bubble.height).toBeLessThan(layout.image.top);
    expect(overlaps(layout.image, layout.bubble)).toBe(false);
  }
});

test("top vote ledger keeps full-body players standing centered on the floor across wide and narrow aspect ratios", () => {
  for (const [width, height, topInset, expectedBeside] of [[1280, 720, 224, true], [1920, 1080, 224, true], [390, 700, 216, false], [320, 455, 150, false]] as const) {
    const layout = layoutSoloPresentation(width, height, 1024, 1536, true, 0, 440, undefined, true, false, topInset);
    expect(layout.beside).toBe(expectedBeside);
    expect(layout.above).toBe(!expectedBeside);
    expect(layout.image.left + layout.image.width / 2).toBeCloseTo(width / 2);
    expect(layout.image.top).toBeGreaterThanOrEqual(topInset);
    expect(layout.bubble.top).toBeGreaterThanOrEqual(topInset);
    expect(layout.image.top + layout.image.height).toBeGreaterThanOrEqual(height - 8);
    expect(layout.image.top + layout.image.height).toBeLessThanOrEqual(height);
    expect(overlaps(layout.headFrame, layout.bubble)).toBe(false);
    if (!expectedBeside) {
      expect(overlaps(layout.image, layout.bubble)).toBe(false);
      expect(layout.bubble.top + layout.bubble.height).toBeLessThan(layout.image.top);
    }
  }
  const silent = layoutSoloPresentation(390, 700, 1024, 1536, true, 0, 440, undefined, false, false, 216);
  expect(silent.image.top).toBeGreaterThanOrEqual(216);
  expect(silent.image.top + silent.image.height).toBeGreaterThanOrEqual(692);
});

test("short narrow full-body stages keep the player tall on the floor and put speech under their head", () => {
  for (const [width, height] of [[360, 207], [360, 240], [390, 260]]) {
    const spoken = layoutSoloPresentation(width!, height!, 1024, 1536, true, 0, 440);
    const silent = layoutSoloPresentation(width!, height!, 1024, 1536, true, 0, 440, undefined, false);
    expect(spoken.beside).toBe(false);
    expect(spoken.above).toBe(false);
    // Player stays full height rather than shrinking to a tiny figure under a top speech bubble.
    expect(spoken.image.height).toBeGreaterThanOrEqual(height! - 20);
    expect(spoken.image).toEqual(silent.image);
    expect(spoken.image.left + spoken.image.width / 2).toBeCloseTo(width! / 2);
    expect(spoken.image.top + spoken.image.height).toBeGreaterThanOrEqual(height! - 8);
    expect(spoken.image.top + spoken.image.height).toBeLessThanOrEqual(height!);
    // Speech bubble sits cleanly below the speaker's head and inside the stage.
    expect(overlaps(spoken.headFrame, spoken.bubble)).toBe(false);
    expect(spoken.bubble.top).toBeGreaterThanOrEqual(spoken.headFrame.top + spoken.headFrame.height + 8);
    expect(spoken.bubble.top + spoken.bubble.height).toBeLessThanOrEqual(height!);
    expect(spoken.bubble.height).toBeGreaterThanOrEqual(64);
  }
});
