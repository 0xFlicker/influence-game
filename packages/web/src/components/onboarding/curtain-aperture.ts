import {
  PLAYER_VOICES,
  type StockVoice,
} from "@influence/engine/voice-catalog";
import type { AgentGender } from "@/lib/api";

export const ONBOARDING_MEDIA_VERSION = "v1" as const;

export const ONBOARDING_MEDIA_FILES = {
  hallBackground: "hall-stage-bg.webp",
  stage1Video: "stage1.mp4",
  stage1ClosedStill: "stage1-closed.webp",
  stage2Video: "stage2.mp4",
  stage2OpenStill: "stage2-open.webp",
  approachScore: "approach-score.mp3",
  revealScore: "reveal-score.mp3",
} as const;

export type OnboardingMediaUrls = Record<keyof typeof ONBOARDING_MEDIA_FILES, string>;

export const ONBOARDING_MEDIA: Readonly<OnboardingMediaUrls> = {
  hallBackground: `/onboarding/${ONBOARDING_MEDIA_FILES.hallBackground}`,
  stage1Video: `/onboarding/${ONBOARDING_MEDIA_FILES.stage1Video}`,
  stage1ClosedStill: `/onboarding/${ONBOARDING_MEDIA_FILES.stage1ClosedStill}`,
  stage2Video: `/onboarding/${ONBOARDING_MEDIA_FILES.stage2Video}`,
  stage2OpenStill: `/onboarding/${ONBOARDING_MEDIA_FILES.stage2OpenStill}`,
  approachScore: `/onboarding/${ONBOARDING_MEDIA_FILES.approachScore}`,
  revealScore: `/onboarding/${ONBOARDING_MEDIA_FILES.revealScore}`,
};

/**
 * Resolve onboarding media URLs against the public CDN asset origin (e.g.
 * `https://assets.thehouse.game/onboarding/v1/...`) when configured, falling
 * back to same-origin `/onboarding/...` in local development and tests.
 */
export function resolveOnboardingMedia(
  publicMediaBaseUrl?: string | null,
): Readonly<OnboardingMediaUrls> {
  const trimmed = publicMediaBaseUrl?.trim().replace(/\/+$/, "") ?? "";
  if (!trimmed) return ONBOARDING_MEDIA;
  const prefix = `${trimmed}/onboarding/${ONBOARDING_MEDIA_VERSION}`;
  return {
    hallBackground: `${prefix}/${ONBOARDING_MEDIA_FILES.hallBackground}`,
    stage1Video: `${prefix}/${ONBOARDING_MEDIA_FILES.stage1Video}`,
    stage1ClosedStill: `${prefix}/${ONBOARDING_MEDIA_FILES.stage1ClosedStill}`,
    stage2Video: `${prefix}/${ONBOARDING_MEDIA_FILES.stage2Video}`,
    stage2OpenStill: `${prefix}/${ONBOARDING_MEDIA_FILES.stage2OpenStill}`,
    approachScore: `${prefix}/${ONBOARDING_MEDIA_FILES.approachScore}`,
    revealScore: `${prefix}/${ONBOARDING_MEDIA_FILES.revealScore}`,
  };
}

/**
 * Measured 6-point curtain opening keyframes from `stage2.mp4` (24fps, locked camera).
 * Tuple: [timeSec, topLeft%, topRight%, midLeft%, midRight%, botLeft%, botRight%]
 * at y = 16%, 50%, 72.5% of the 16:9 stage frame.
 */
const CURTAIN_KEYFRAMES: ReadonlyArray<
  readonly [number, number, number, number, number, number, number]
> = [
  [0.0, 50.0, 50.0, 50.0, 50.0, 50.0, 50.0],
  [1.5, 50.0, 50.0, 50.0, 50.0, 50.0, 50.0],
  [1.667, 49.84, 50.94, 50.0, 50.0, 50.0, 50.0],
  [1.833, 48.91, 51.56, 49.84, 50.62, 50.0, 50.0],
  [2.0, 47.97, 52.5, 48.91, 51.25, 49.84, 50.62],
  [2.167, 47.03, 53.44, 47.97, 52.19, 48.91, 51.25],
  [2.333, 45.78, 54.69, 46.72, 53.44, 47.66, 52.5],
  [2.5, 44.22, 55.94, 45.47, 54.69, 46.09, 53.75],
  [2.667, 42.97, 57.19, 43.91, 56.25, 44.53, 55.62],
  [2.833, 41.41, 58.75, 42.34, 57.81, 42.66, 57.19],
  [3.0, 40.16, 60.31, 40.47, 59.38, 41.09, 59.06],
  [3.167, 38.28, 61.88, 38.91, 61.25, 39.22, 60.94],
  [3.333, 36.72, 63.44, 37.34, 63.12, 37.66, 62.81],
  [3.5, 35.47, 64.69, 35.78, 64.69, 35.78, 64.38],
  [3.667, 33.91, 66.56, 34.06, 66.25, 34.22, 66.25],
  [3.833, 32.34, 67.81, 32.66, 67.81, 32.66, 67.81],
  [4.0, 31.09, 69.38, 31.09, 69.22, 31.09, 69.38],
  [4.167, 29.84, 70.62, 30.16, 70.62, 29.84, 70.62],
  [4.333, 28.91, 71.25, 28.91, 71.56, 28.91, 71.56],
  [4.5, 29.22, 70.94, 27.97, 72.5, 27.66, 72.81],
  [4.667, 29.84, 70.94, 27.34, 73.44, 27.03, 73.44],
  [4.833, 29.84, 70.31, 26.88, 73.75, 26.72, 73.44],
  [5.0, 30.16, 70.0, 26.72, 74.06, 26.72, 73.12],
  [5.333, 30.47, 69.69, 26.56, 73.75, 27.66, 72.5],
];

const FULLY_OPEN_WIDTH = 73.75 - 26.56 - 0.5;

export interface CurtainApertureSample {
  visible: boolean;
  openFraction: number;
  spotlightBrightness: number;
  clipPath: string;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Sample the exact stage curtain aperture polygon and stage lighting brightness
 * at a given playback timestamp (seconds) of `stage2.mp4`.
 */
export function sampleCurtainAperture(timeSeconds: number): CurtainApertureSample {
  const t = Number.isFinite(timeSeconds) ? Math.max(0, timeSeconds) : 0;
  const first = CURTAIN_KEYFRAMES[0]!;
  const last = CURTAIN_KEYFRAMES[CURTAIN_KEYFRAMES.length - 1]!;

  let tl = last[1];
  let tr = last[2];
  let ml = last[3];
  let mr = last[4];
  let bl = last[5];
  let br = last[6];

  if (t <= first[0]) {
    [, tl, tr, ml, mr, bl, br] = first;
  } else if (t < last[0]) {
    for (let i = 0; i < CURTAIN_KEYFRAMES.length - 1; i += 1) {
      const a = CURTAIN_KEYFRAMES[i]!;
      const b = CURTAIN_KEYFRAMES[i + 1]!;
      if (t >= a[0] && t <= b[0]) {
        const span = b[0] - a[0];
        const frac = span > 0 ? (t - a[0]) / span : 0;
        tl = lerp(a[1], b[1], frac);
        tr = lerp(a[2], b[2], frac);
        ml = lerp(a[3], b[3], frac);
        mr = lerp(a[4], b[4], frac);
        bl = lerp(a[5], b[5], frac);
        br = lerp(a[6], b[6], frac);
        break;
      }
    }
  }

  // Slight inward velvet-fringe inset while parting so the character never
  // bleeds in front of the golden tassels at the bottom hem.
  const inset = t >= 1.65 && t <= 3.6 ? 0.75 : 0.25;
  const clampPair = (l: number, r: number): [number, number] => {
    const nl = l + inset;
    const nr = r - inset;
    return nl >= nr ? [50, 50] : [nl, nr];
  };
  const [ctl, ctr] = clampPair(tl, tr);
  const [cml, cmr] = clampPair(ml, mr);
  const [cbl, cbr] = clampPair(bl, br);

  const midWidth = Math.max(0, cmr - cml);
  const openFraction = Math.min(1, Math.max(0, midWidth / FULLY_OPEN_WIDTH));
  const visible = ctr - ctl > 0.2 || cmr - cml > 0.2 || cbr - cbl > 0.2;

  // Warm overhead spotlights ignite as the curtains part (t = 1.8s -> 4.2s).
  const lightProgress = Math.min(1, Math.max(0, (t - 1.8) / 2.4));
  const easedLight = 1 - (1 - lightProgress) ** 2;
  const spotlightBrightness = 0.28 + 0.72 * easedLight;

  const clipPath = `polygon(${ctl.toFixed(2)}% 15.5%, ${ctr.toFixed(2)}% 15.5%, ${cmr.toFixed(2)}% 50%, ${cbr.toFixed(2)}% 72.5%, ${cbl.toFixed(2)}% 72.5%, ${cml.toFixed(2)}% 50%)`;

  return {
    visible,
    openFraction,
    spotlightBrightness,
    clipPath,
  };
}

export const FULLY_OPEN_APERTURE: CurtainApertureSample =
  sampleCurtainAperture(6.0);

/**
 * Resolve the voice used when the contestant first speaks on stage:
 * preserves any already-chosen voice, otherwise picks a gender-matched voice
 * from `PLAYER_VOICES` (random by default, injectable RNG for tests).
 */
export function pickDefaultRevealVoice(
  gender: AgentGender | "" | null | undefined,
  currentVoiceId: string | null | undefined,
  rng: () => number = Math.random,
): StockVoice {
  if (currentVoiceId) {
    const existing = PLAYER_VOICES.find((voice) => voice.id === currentVoiceId);
    if (existing) return existing;
  }
  const desiredGender =
    gender === "male"
      ? "male"
      : gender === "female"
        ? "female"
        : null;
  const pool = desiredGender
    ? PLAYER_VOICES.filter((voice) => voice.gender === desiredGender)
    : [];
  const candidates = pool.length > 0 ? pool : PLAYER_VOICES;
  const index = Math.min(
    candidates.length - 1,
    Math.max(0, Math.floor(rng() * candidates.length)),
  );
  return candidates[index] ?? PLAYER_VOICES[0]!;
}
