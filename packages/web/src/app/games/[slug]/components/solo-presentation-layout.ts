import { validHeadRectangle, type HeadRectangle } from "@influence/engine/character-portrait";
import type { SceneFrame } from "./visual-scene-layout";

const DEFAULT_FULL_BODY_HEAD: HeadRectangle = { x: 0.38, y: 0.05, width: 0.24, height: 0.16 };

export type SoloAnchorMode = "centered" | "side-by-side";

export function layoutSoloPresentation(width: number, height: number, imageWidth: number, imageHeight: number,
  fullBody: boolean, controlsInset: number, speechHeight: number, head?: HeadRectangle, showSpeech = true, compactSideBySide = false, topInset = 0, anchorMode: SoloAnchorMode = "centered") {
  const margin = 12;
  const topBound = Math.max(0, topInset);
  const bottomBound = Math.max(topBound, height - controlsInset);
  const available = Math.max(0, bottomBound - topBound);
  if (!fullBody) {
    // A short embedded player needs the speech beside its portrait: stacking
    // would leave less than one readable line after the header and ledger.
    const beside = width >= 760 || (width >= 480 && available < 320);
    const bubbleWidth = Math.max(0, Math.min(720, beside ? width * .43 : width - margin * 2));
    // A role label, padding and page indicator still need room for a full
    // readable line when a narrow ballot shares the stage with its ledger.
    const minimumBubble = Math.min(136, Math.max(0, available - 84));
    const bubbleHeight = Math.max(0, Math.min(speechHeight, 440, beside ? available - 24 : Math.max(available * .44, minimumBubble)));
    const diameter = Math.max(0, Math.min(440, width * (beside ? .32 : .68), beside ? available * .8 : available - bubbleHeight - 56));
    const groupWidth = diameter + 40 + bubbleWidth;
    const image = { width: diameter, height: diameter, left: beside ? (width - groupWidth) / 2 : (width - diameter) / 2,
      top: topBound + (beside ? (available - diameter) / 2 : Math.max(margin, (available - diameter - bubbleHeight - 24) / 2)) };
    const headFrame: SceneFrame = { left: image.left + diameter * .24, top: image.top + diameter * .12, width: diameter * .52, height: diameter * .52 };
    const bubble = { left: beside ? image.left + diameter + 40 : (width - bubbleWidth) / 2,
      top: beside ? topBound + Math.max(margin, (available - bubbleHeight) / 2) : image.top + diameter + 24,
      width: bubbleWidth, height: bubbleHeight };
    return { image, bubble, above: false, beside, headFrame, headCenterX: image.left + diameter / 2, headCenterY: image.top + diameter / 2, tailLeft: bubbleWidth / 2, tailTop: bubbleHeight / 2 };
  }
  const ratio = imageWidth > 0 && imageHeight > 0 ? imageWidth / imageHeight : 2 / 3;
  const floorPad = Math.min(controlsInset > 0 ? 8 : 4, available / 2);
  const measured = validHeadRectangle(head) ? head : DEFAULT_FULL_BODY_HEAD;

  if (anchorMode === "centered") {
    const headGap = 14;
    const fullArtWidth = Math.max(0, width - margin * 2);
    const fullArtHeight = Math.max(0, available - margin - floorPad);
    const fullH = Math.min(fullArtHeight, fullArtWidth / ratio);
    const fullW = fullH * ratio;
    const centeredLeft = (width - fullW) / 2;
    const centeredHeadRight = centeredLeft + fullW * (measured.x + measured.width);
    const centeredRightSpace = width - (centeredHeadRight + headGap) - margin;
    const centeredBesideFits = width >= 540 && centeredRightSpace >= 220;
    const compactBesideFits = compactSideBySide && width >= 320 && available < 320;
    const beside = centeredBesideFits || compactBesideFits;

    if (beside) {
      const h = fullH, w = fullW;
      const minCompactBubble = Math.min(180, width * .52);
      const deficit = centeredBesideFits ? 0 : Math.max(0, minCompactBubble - centeredRightSpace);
      const image: SceneFrame = {
        left: Math.max(margin, centeredLeft - deficit),
        top: Math.max(topBound, bottomBound - floorPad - h),
        width: w,
        height: h,
      };
      const headFrame: SceneFrame = {
        left: image.left + w * measured.x,
        top: image.top + h * measured.y,
        width: w * measured.width,
        height: h * measured.height,
      };
      const headX = headFrame.left + headFrame.width / 2;
      const headY = headFrame.top + headFrame.height / 2;
      const bubbleLeft = headFrame.left + headFrame.width + headGap;
      const rightSpace = Math.max(0, width - bubbleLeft - margin);
      const textWidth = Math.min(620, rightSpace);
      const bubbleHeight = showSpeech ? Math.max(0, Math.min(speechHeight, Math.max(0, available - margin * 2))) : 0;
      const bubbleTop = Math.max(topBound + margin, Math.min(bottomBound - margin - bubbleHeight, headY - Math.min(44, bubbleHeight * .35)));
      const bubble: SceneFrame = { left: bubbleLeft, top: bubbleTop, width: textWidth, height: bubbleHeight };
      return {
        image,
        bubble,
        above: false,
        beside: true,
        headFrame,
        headCenterX: headX,
        headCenterY: headY,
        tailLeft: Math.max(16, Math.min(textWidth - 16, headX - bubble.left)),
        tailTop: Math.max(16, Math.min(bubbleHeight - 16, headY - bubble.top)),
      };
    }

    // Portrait / narrow views keep the full-body speaker horizontally centered on the floor
    // with the speech bubble right above their head and a downward caret aimed at their face.
    // When stacking speech above would crush the character on a short, narrow stage (e.g. 360x240),
    // keep the player tall on the floor and anchor the speech bubble below their head over their
    // lower body with an upward caret instead.
    const gap = 12;
    const textWidth = Math.max(0, width - margin * 2);
    const minimumBubble = Math.min(136, Math.max(0, available - 84));
    const reservedBubbleHeight = showSpeech ? Math.max(0, Math.min(speechHeight, Math.max(available * .36, minimumBubble))) : 0;
    const artWidth = Math.max(0, width - margin * 2);
    const artHeight = Math.max(0, available - margin - floorPad - (showSpeech ? reservedBubbleHeight + gap : 0));

    if (showSpeech && artHeight < 120 && fullH > artHeight) {
      const h = fullH, w = fullW;
      const image: SceneFrame = { left: (width - w) / 2, top: Math.max(topBound, bottomBound - floorPad - h), width: w, height: h };
      const headFrame: SceneFrame = {
        left: image.left + w * measured.x,
        top: image.top + h * measured.y,
        width: w * measured.width,
        height: h * measured.height,
      };
      const headX = headFrame.left + headFrame.width / 2;
      const headY = headFrame.top + headFrame.height / 2;
      const underBottomMargin = Math.min(margin, 8);
      const underTopMin = headFrame.top + headFrame.height + 10;
      const underSpace = bottomBound - underBottomMargin - underTopMin;
      if (underSpace >= 64) {
        const bubbleHeight = Math.max(0, Math.min(speechHeight, underSpace));
        const bubble: SceneFrame = {
          left: margin,
          top: bottomBound - underBottomMargin - bubbleHeight,
          width: textWidth,
          height: bubbleHeight,
        };
        return {
          image,
          bubble,
          above: false,
          beside: false,
          headFrame,
          headCenterX: headX,
          headCenterY: headY,
          tailLeft: Math.max(16, Math.min(textWidth - 16, headX - bubble.left)),
          tailTop: Math.max(16, Math.min(bubbleHeight - 16, headY - bubble.top)),
        };
      }
    }

    const h = Math.min(artHeight, artWidth / ratio), w = h * ratio;
    const image: SceneFrame = { left: (width - w) / 2, top: Math.max(topBound, bottomBound - floorPad - h), width: w, height: h };
    const headFrame: SceneFrame = {
      left: image.left + w * measured.x,
      top: image.top + h * measured.y,
      width: w * measured.width,
      height: h * measured.height,
    };
    const headX = headFrame.left + headFrame.width / 2;
    const headY = headFrame.top + headFrame.height / 2;
    const bubbleHeight = !showSpeech ? 0 : Math.max(0, Math.min(speechHeight, image.top - gap - (topBound + margin)));
    const bubble: SceneFrame = { left: margin, top: Math.max(topBound, image.top - gap - bubbleHeight), width: textWidth, height: bubbleHeight };
    return {
      image,
      bubble,
      above: true,
      beside: false,
      headFrame,
      headCenterX: headX,
      headCenterY: headY,
      tailLeft: Math.max(16, Math.min(textWidth - 16, headX - bubble.left)),
      tailTop: Math.max(16, Math.min(bubbleHeight - 16, headY - bubble.top)),
    };
  }

  // Side-by-side mode reserves a dedicated right-hand UI column beside the speaker
  // (used by FormatMenuStage for Empowered format cards + House message).
  const beside = width >= 760 || (width >= (compactSideBySide ? 320 : 480) && available < 320);
  const gap = beside ? 20 : 12;
  const textWidth = Math.max(0, beside ? Math.min(720, width * .46) : width - margin * 2);
  const minimumBubble = Math.min(136, Math.max(0, available - 84));
  const reservedBubbleHeight = showSpeech ? Math.max(0, Math.min(speechHeight, beside ? available * .8 : Math.max(available * .36, minimumBubble))) : 0;
  const artWidth = Math.max(0, beside ? width - margin * 2 - (textWidth + gap) * (showSpeech ? 1 : 0) : width - margin * 2);
  const artHeight = Math.max(0, beside ? available - margin - floorPad : available - margin - floorPad - (showSpeech ? reservedBubbleHeight + gap : 0));
  const h = Math.min(artHeight, artWidth / ratio), w = h * ratio;
  const textColumns = showSpeech ? 1 : 0;
  const groupLeft = (width - w - textColumns * (textWidth + gap)) / 2;
  const image: SceneFrame = {left: beside ? groupLeft : margin + (artWidth - w) / 2, top: Math.max(topBound, bottomBound - floorPad - h), width:w, height:h};
  const headFrame: SceneFrame = { left: image.left + w * measured.x, top: image.top + h * measured.y, width: w * measured.width, height: h * measured.height };
  const headX = headFrame.left + headFrame.width / 2;
  const headY = headFrame.top + headFrame.height / 2;
  const above = !beside;
  const bubbleHeight = !showSpeech ? 0
    : beside ? reservedBubbleHeight
    : Math.max(0, Math.min(speechHeight, image.top - gap - (topBound + margin)));
  const bubble: SceneFrame = {left: beside ? image.left + w + gap : margin,
    top: beside ? Math.max(topBound + margin, Math.min(bottomBound - margin - bubbleHeight, headY - 32)) : Math.max(topBound, image.top - gap - bubbleHeight), width:textWidth, height:bubbleHeight};
  return {image, bubble, above, beside, headFrame, headCenterX: headX, headCenterY: headY, tailLeft: Math.max(16, Math.min(textWidth - 16, headX - bubble.left)),
    tailTop: Math.max(16, Math.min(bubbleHeight - 16, headY - bubble.top))};
}
