import { describe, expect, test } from "bun:test";
import { paginateSpeech } from "../app/games/[slug]/components/speech-pages";
import { fitTimedSpeechLayout } from "../app/games/[slug]/components/timed-speech";

function createSyntheticMeasurer(baseFontSize: number, baseLineHeight: number, clientWidth: number) {
  let activeFontSize: number | null = null;
  const applySize = (size: number | null) => {
    activeFontSize = size;
  };
  const currentFont = () => activeFontSize ?? baseFontSize;
  const currentLineHeight = () => activeFontSize === null
    ? baseLineHeight
    : Math.round(activeFontSize * 1.4 * 10) / 10;
  const measureText = (candidate: string) => {
    if (!candidate) return { scrollHeight: 0, scrollWidth: 0 };
    const font = currentFont();
    const charWidth = font * 0.56;
    const rawWidth = candidate.length * charWidth;
    const lines = Math.max(1, Math.ceil(rawWidth / clientWidth));
    return {
      scrollHeight: lines * currentLineHeight(),
      scrollWidth: lines === 1 ? rawWidth : clientWidth,
    };
  };
  return {
    applySize,
    measureText,
    getFontSize: () => activeFontSize,
    getEffectiveFontSize: currentFont,
    getLineHeight: currentLineHeight,
  };
}

describe("fitTimedSpeechLayout", () => {
  test("fits single-line House summary in a 38px desktop EliminationOverlayCard box without phantom page-counter tax", () => {
    const text = "The votes have settled this round. The margin speaks for itself.";
    const env = createSyntheticMeasurer(16, 24, 640);
    const plan = fitTimedSpeechLayout({
      text,
      fullHeight: 38,
      clientWidth: 640,
      baseFontSize: 16,
      growToLine: true,
      pageCounter: true,
      applySize: env.applySize,
      measureText: env.measureText,
    });
    const pages = paginateSpeech(text, (candidate) => env.measureText(candidate).scrollHeight <= plan.effectiveHeight + 0.5);
    expect(plan.showCounter).toBe(false);
    expect(plan.effectiveHeight).toBe(38);
    expect(pages).toEqual([text]);
    expect(env.getEffectiveFontSize()).toBeGreaterThanOrEqual(16);
  });

  test("rescales a two-line summary down to fit on one page inside a tight narrow box instead of paginating", () => {
    const text = "The votes have settled this round. The margin speaks for itself.";
    const env = createSyntheticMeasurer(14, 20, 270);
    const plan = fitTimedSpeechLayout({
      text,
      fullHeight: 38,
      clientWidth: 270,
      baseFontSize: 14,
      growToLine: true,
      pageCounter: true,
      applySize: env.applySize,
      measureText: env.measureText,
    });
    const pages = paginateSpeech(text, (candidate) => env.measureText(candidate).scrollHeight <= plan.effectiveHeight + 0.5);
    expect(plan.showCounter).toBe(false);
    expect(pages).toEqual([text]);
    expect(env.getFontSize()).not.toBeNull();
    expect(env.getEffectiveFontSize()).toBeGreaterThanOrEqual(11);
    expect(env.getEffectiveFontSize()).toBeLessThan(14);
    expect(env.measureText(text).scrollHeight).toBeLessThanOrEqual(38.5);
  });

  test("paginates genuinely long copy on narrow screens while reserving page-counter clearance", () => {
    const text = "Atlas, Vera, Finn, Mira, Rex, Lyra, Kael, Echo, Sage, Jace, Rune, and Wren are tied with one vote each. Everyone is in the tie, so nobody is eligible to revote and the wheel will decide who becomes Empowered. Twelve different choices have left the entire cast on exactly equal footing.";
    const env = createSyntheticMeasurer(14, 20, 270);
    const plan = fitTimedSpeechLayout({
      text,
      fullHeight: 44,
      clientWidth: 270,
      baseFontSize: 14,
      growToLine: true,
      pageCounter: true,
      applySize: env.applySize,
      measureText: env.measureText,
    });
    const pages = paginateSpeech(text, (candidate) => env.measureText(candidate).scrollHeight <= plan.effectiveHeight + 0.5);
    expect(plan.showCounter).toBe(true);
    expect(plan.effectiveHeight).toBe(22);
    expect(env.getFontSize()).toBeNull();
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.trim().length).toBeGreaterThan(3);
      expect(env.measureText(page).scrollHeight).toBeLessThanOrEqual(plan.effectiveHeight + 0.5);
    }
  });

  test("rescales line height when paginating in a short desktop box so single-character pagination never happens", () => {
    const text = "Atlas, Vera, Finn, Mira, Rex, Lyra, Kael, Echo, Sage, Jace, Rune, and Wren are tied with one vote each and the wheel will decide who becomes Empowered tonight.";
    // 44px inner height at 16px/24px line-height leaves only 22px after the 22px counter (2px short of 24px).
    const env = createSyntheticMeasurer(16, 24, 280);
    const plan = fitTimedSpeechLayout({
      text,
      fullHeight: 44,
      clientWidth: 280,
      baseFontSize: 16,
      growToLine: true,
      pageCounter: true,
      applySize: env.applySize,
      measureText: env.measureText,
    });
    const pages = paginateSpeech(text, (candidate) => env.measureText(candidate).scrollHeight <= plan.effectiveHeight + 0.5);
    expect(plan.showCounter).toBe(true);
    expect(plan.effectiveHeight).toBe(22);
    expect(env.getEffectiveFontSize()).toBeGreaterThanOrEqual(11);
    expect(env.getEffectiveFontSize()).toBeLessThan(16);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.trim().length).toBeGreaterThan(3);
      expect(env.measureText(page).scrollHeight).toBeLessThanOrEqual(plan.effectiveHeight + 0.5);
    }
  });

  test("drops bottom counter reserve in extreme sub-37px boxes so paginated lines still fit cleanly", () => {
    const text = "Atlas, Vera, Finn, Mira, Rex, Lyra, Kael, Echo, Sage, Jace, Rune, and Wren are tied with one vote each.";
    const env = createSyntheticMeasurer(16, 24, 200);
    const plan = fitTimedSpeechLayout({
      text,
      fullHeight: 28,
      clientWidth: 200,
      baseFontSize: 16,
      growToLine: false,
      pageCounter: true,
      applySize: env.applySize,
      measureText: env.measureText,
    });
    const pages = paginateSpeech(text, (candidate) => env.measureText(candidate).scrollHeight <= plan.effectiveHeight + 0.5);
    expect(plan.showCounter).toBe(false);
    expect(plan.effectiveHeight).toBe(28);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.trim().length).toBeGreaterThan(3);
    }
  });
});
