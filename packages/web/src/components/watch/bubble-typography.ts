import {paginateSpeech} from "@/app/games/[slug]/components/speech-pages";

/** Both sides of the shared two-pixel speech/thought outline consume content space. */
export const BUBBLE_BORDER_INSET = 4;

export interface BubbleTypography {
  width: number; height: number; fontSize: number; lineHeight: number; pages: string[]; footerHeight: number; headerHeight: number;
}
export interface BubbleBudget {width: number; height: number; chrome: number; padding: number; maxFont: number; minFont: number; minWidth?: number}
export type MeasureBubbleText = (text: string, width: number, fontSize: number) => number;

/** Keep video text legible; paginate long passages instead of shrinking below this floor. */
export function bubbleFontRange(width: number, compact: boolean, height?: number) {
  if (compact) return {minFont: 14, maxFont: 20};
  const byWidth = width < 480
    ? Math.max(14, Math.min(18, width * .04))
    : Math.max(16, Math.min(36, width * .05));
  const byHeight = height === undefined
    ? byWidth
    : Math.max(14, Math.min(36, (height - 54) / 8.5));
  const minFont = Math.round(Math.max(14, Math.min(byWidth, byHeight)));
  const maxFont = Math.min(44, minFont + Math.round(Math.max(6, Math.min(10, width * .014))));
  return {minFont, maxFont};
}

/** Shared bubble padding and header scale so narrow or short stages fit more dialogue. */
export function bubbleChromeMetrics(width: number, height: number, compact: boolean) {
  const veryTight = compact || height < 140;
  const tight = veryTight || width < 480 || height < 220;
  return {
    tight,
    padding: veryTight ? 10 : tight ? 12 : 18,
    headerFontSize: tight ? 14 : 16,
    headerLineHeight: tight ? 18 : 20,
    headerMarginBottom: veryTight ? 4 : tight ? 6 : 8,
  };
}

/** Choose type and one frame for the entire message, never for its current page. */
export function fitBubbleText(text: string, budget: BubbleBudget, measure: MeasureBubbleText): BubbleTypography {
  const {width, height, chrome, padding, maxFont, minFont} = budget;
  const lineHeight = 1.4;
  let fittedWidth = width;
  let contentWidth = Math.max(1, width - padding * 2 - BUBBLE_BORDER_INSET);
  const room = Math.max(1, height - chrome);
  let fontSize = maxFont;
  while (fontSize > minFont && measure(text, contentWidth, fontSize) > room) fontSize--;
  const naturalHeight = measure(text, contentWidth, fontSize);
  // A brief reply should not look like a full-width banner. Keep enough width
  // for the speaker label, and preserve the chosen line count while tightening.
  if (naturalHeight <= room && naturalHeight <= fontSize * lineHeight * 2 + .5 && width > 240) {
    let low = Math.min(Math.floor(width), Math.max(240,Math.ceil(budget.minWidth ?? 240))), high = Math.floor(width);
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (measure(text, Math.max(1, mid - padding * 2 - BUBBLE_BORDER_INSET), fontSize) <= naturalHeight + .5) high = mid;
      else low = mid + 1;
    }
    fittedWidth = low; contentWidth = Math.max(1, fittedWidth - padding * 2 - BUBBLE_BORDER_INSET);
  }
  const multipage = measure(text, contentWidth, fontSize) > room;
  const footer = multipage && room >= fontSize * lineHeight + 22 ? 22 : 0;
  const pages = paginateSpeech(text, page => measure(page, contentWidth, fontSize) <= Math.max(1, room - footer));
  const tallest = Math.max(...pages.map(page => measure(page, contentWidth, fontSize)));
  return {width:fittedWidth, height: Math.min(height, Math.ceil(tallest + chrome + footer)), fontSize, lineHeight, pages, footerHeight:footer, headerHeight:chrome - padding * 2 - BUBBLE_BORDER_INSET};
}
