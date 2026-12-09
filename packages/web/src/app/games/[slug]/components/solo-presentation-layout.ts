import { validHeadRectangle, type HeadRectangle } from "@influence/engine/character-portrait";
import type { SceneFrame } from "./visual-scene-layout";

export function layoutSoloPresentation(width: number, height: number, imageWidth: number, imageHeight: number,
  fullBody: boolean, controlsInset: number, speechHeight: number, head?: HeadRectangle, showSpeech = true, compactSideBySide = false, topInset = 0) {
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
    const bubble = { left: beside ? image.left + diameter + 40 : (width - bubbleWidth) / 2,
      top: beside ? topBound + Math.max(margin, (available - bubbleHeight) / 2) : image.top + diameter + 24,
      width: bubbleWidth, height: bubbleHeight };
    return { image, bubble, above: false, beside, tailLeft: bubbleWidth / 2, tailTop: bubbleHeight / 2 };
  }
  const ratio = imageWidth > 0 && imageHeight > 0 ? imageWidth / imageHeight : 2 / 3;
  const beside = width >= 760 || (width >= (compactSideBySide ? 320 : 480) && available < 320);
  const gap = beside ? 20 : 12;
  const floorPad = Math.min(controlsInset > 0 ? 8 : 4, available / 2);
  const textWidth = Math.max(0, beside ? Math.min(720, width * .46) : width - margin * 2);
  const minimumBubble = Math.min(136, Math.max(0, available - 84));
  const reservedBubbleHeight = showSpeech ? Math.max(0, Math.min(speechHeight, beside ? available * .8 : Math.max(available * .36, minimumBubble))) : 0;
  // Full-body characters stand on the floor; narrow views place speech above their head.
  const artWidth = Math.max(0, beside ? width - margin * 2 - (textWidth + gap) * (showSpeech ? 1 : 0) : width - margin * 2);
  const artHeight = Math.max(0, beside ? available - margin - floorPad : available - margin - floorPad - (showSpeech ? reservedBubbleHeight + gap : 0));
  const h = Math.min(artHeight, artWidth / ratio), w = h * ratio;
  // Center the actual contained portrait and its text as one group. The art
  // column can be much wider than the image on ultrawide screens.
  const textColumns = showSpeech ? 1 : 0;
  const groupLeft = (width - w - textColumns * (textWidth + gap)) / 2;
  const image: SceneFrame = {left: beside ? groupLeft : margin + (artWidth - w) / 2, top: Math.max(topBound, bottomBound - floorPad - h), width:w, height:h};
  const measured = validHeadRectangle(head) ? head : null;
  const headX = image.left + image.width * (measured ? measured.x + measured.width / 2 : .5);
  const headY = image.top + image.height * (measured ? measured.y + measured.height / 2 : .12);
  const above = !beside;
  const bubbleHeight = !showSpeech ? 0
    : beside ? reservedBubbleHeight
    : Math.max(0, Math.min(speechHeight, image.top - gap - (topBound + margin)));
  const bubble: SceneFrame = {left: beside ? image.left + w + gap : margin,
    top: beside ? Math.max(topBound + margin, Math.min(bottomBound - margin - bubbleHeight, headY - 32)) : Math.max(topBound, image.top - gap - bubbleHeight), width:textWidth, height:bubbleHeight};
  return {image, bubble, above, beside, tailLeft: Math.max(16, Math.min(textWidth - 16, headX - bubble.left)),
    tailTop: Math.max(16, Math.min(bubbleHeight - 16, headY - bubble.top))};
}
