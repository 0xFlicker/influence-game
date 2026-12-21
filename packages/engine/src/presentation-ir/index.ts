export {
  PRESENTATION_GAME_KINDS,
  PRESENTATION_IR_VERSION,
  type CanonicalAudioBinding,
  type CanonicalAudioBindingRole,
  type CanonicalMomentAnchor,
  type CanonicalPresentationCueIR,
  type CanonicalSpeechChannel,
  type CanonicalStageChrome,
  type CanonicalThinkingFocus,
  type PresentationGameKind,
  type PresentationStageKind,
  type PresentationTimingKind,
} from "./types";

export {
  buildCanonicalAnchorKey,
  isCanonicalSpeakableCue,
  resolveCanonicalCueBodyText,
  resolveCanonicalCueSpeaker,
  validateCanonicalPresentationCueIR,
} from "./helpers";
