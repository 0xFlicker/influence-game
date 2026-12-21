/**
 * Canonical Presentation & Cue IR (`@influence/engine/presentation-ir`).
 *
 * Single typed intermediate representation unifying Influence, Werewolf, and
 * Puzzler presentation metadata across live viewer, replay, Studio Source,
 * Studio Selected Cut, and Remotion video exports (`ReplayManifest` / `HouseReplay`).
 */

export const PRESENTATION_IR_VERSION = 1 as const;

export const PRESENTATION_GAME_KINDS = ["influence", "werewolf", "puzzler"] as const;
export type PresentationGameKind = (typeof PRESENTATION_GAME_KINDS)[number];

export type PresentationStageKind =
  | "opening"
  | "thinking"
  | "influence"
  | "werewolf"
  | "puzzler";

export type PresentationTimingKind =
  | "opening"
  | "thinking"
  | "speech"
  | "ballot"
  | "tally"
  | "scene"
  | "result";

/** Shared player stage chrome derived canonically from the cue. */
export interface CanonicalStageChrome {
  readonly showHeaderBar: boolean;
  readonly headerLabel: string;
  readonly activeFormatId?: string | null;
  readonly isDiaryRoom?: boolean;
}

/** Shared private thinking focus metadata across all three game kinds. */
export interface CanonicalThinkingFocus {
  readonly actorId: string;
  readonly speakerName: string;
  readonly text: string;
  readonly roleLabel?: string;
  readonly itemLabels?: readonly string[];
  /** True when the cue is a standalone thought-only shot (no spoken response). */
  readonly standalone: boolean;
}

/** Shared spoken line metadata (contestant speech or House narration). */
export interface CanonicalSpeechChannel {
  readonly messageId: string;
  /** `null` denotes The House / narrator voice. */
  readonly speakerId: string | null;
  readonly speakerName: string;
  readonly text: string;
  /** Exact canonical text bound to published TTS when display copy differs. */
  readonly recordingText?: string;
  readonly isNarrator: boolean;
}

export type CanonicalAudioBindingRole = "speech" | "thinking" | "narrator";

/** Single canonical audio binding identity shared by Studio, audio pipeline, and exports. */
export interface CanonicalAudioBinding {
  readonly clipKey: string;
  /** `null` for House narrator clips; seat/player ID for contestant clips. */
  readonly speakerId: string | null;
  readonly speakerName: string;
  readonly canonicalText: string;
  readonly role: CanonicalAudioBindingRole;
}

/** Stable cross-surface moment-sharing & seek anchor. */
export interface CanonicalMomentAnchor {
  readonly gameKind: PresentationGameKind;
  readonly momentId?: string;
  readonly eventSequence?: number | null;
  readonly transcriptId?: number;
  readonly cursor?: number;
  readonly puzzlerMomentId?: string;
  readonly ordinal?: number;
  /** Deterministic share/seek anchor string invariant across Viewer, Studio, and Export. */
  readonly canonicalKey: string;
}

/**
 * Canonical Presentation & Cue IR attached to every compiled cue feeding
 * live playback, Studio Source, Studio Selected Cut, and `ReplayManifest`.
 */
export interface CanonicalPresentationCueIR {
  readonly version: typeof PRESENTATION_IR_VERSION;
  readonly gameKind: PresentationGameKind;
  readonly stageKind: PresentationStageKind;
  readonly timingKind: PresentationTimingKind;
  readonly containsPrivateEvidence: boolean;
  readonly chrome: CanonicalStageChrome;
  readonly thinking: CanonicalThinkingFocus | null;
  readonly speech: CanonicalSpeechChannel | null;
  readonly audioBinding: CanonicalAudioBinding | null;
  readonly anchor: CanonicalMomentAnchor;
}
