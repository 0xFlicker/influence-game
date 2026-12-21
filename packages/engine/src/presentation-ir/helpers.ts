import {
  PRESENTATION_GAME_KINDS,
  PRESENTATION_IR_VERSION,
  type CanonicalMomentAnchor,
  type CanonicalPresentationCueIR,
  type PresentationGameKind,
} from "./types";

/**
 * Deterministic cross-surface anchor key used for moment sharing, Studio seeks,
 * and Viewer/Export parity checks.
 */
export function buildCanonicalAnchorKey(
  input: Omit<CanonicalMomentAnchor, "canonicalKey">,
): string {
  if (input.momentId) {
    return `${input.gameKind}:moment:${input.momentId}`;
  }
  if (input.gameKind === "werewolf" && input.cursor !== undefined) {
    return `werewolf:cursor:${input.cursor}`;
  }
  if (input.gameKind === "puzzler" && input.puzzlerMomentId) {
    return `puzzler:scene:${input.puzzlerMomentId}`;
  }
  if (input.gameKind === "influence") {
    if (input.transcriptId !== undefined) {
      return `influence:transcript:${input.transcriptId}`;
    }
    if (input.eventSequence !== undefined && input.eventSequence !== null) {
      return `influence:event:${input.eventSequence}`;
    }
  }
  return `${input.gameKind}:opening`;
}

/** Single canonical speaker display name shared by Beat Browser, Inspector, and Remotion. */
export function resolveCanonicalCueSpeaker(ir: CanonicalPresentationCueIR): string {
  if (ir.thinking?.standalone) {
    return ir.thinking.speakerName || ir.chrome.headerLabel;
  }
  if (ir.speech?.speakerName) {
    return ir.speech.speakerName;
  }
  if (ir.audioBinding?.speakerName) {
    return ir.audioBinding.speakerName;
  }
  return ir.chrome.headerLabel;
}

/** Single canonical display body text shared by Beat Browser and Inspector. */
export function resolveCanonicalCueBodyText(ir: CanonicalPresentationCueIR): string | undefined {
  if (ir.thinking?.standalone || ir.timingKind === "thinking") {
    return ir.thinking?.text || undefined;
  }
  return ir.speech?.text ?? ir.audioBinding?.canonicalText ?? undefined;
}

export function isCanonicalSpeakableCue(ir: CanonicalPresentationCueIR): boolean {
  return ir.audioBinding !== null;
}

/**
 * Validate a canonical cue IR against bundle-level game kind and audience
 * privacy invariants (Mystery Werewolf & Public Puzzler cannot leak private
 * thinking or private night/pack evidence).
 */
export function validateCanonicalPresentationCueIR(
  ir: CanonicalPresentationCueIR,
  expected: {
    readonly gameKind: PresentationGameKind;
    readonly disallowPrivate: boolean;
  },
): void {
  if (ir.version !== PRESENTATION_IR_VERSION) {
    throw new Error(`Unsupported presentation IR version: ${String(ir.version)}`);
  }
  if (!PRESENTATION_GAME_KINDS.includes(ir.gameKind)) {
    throw new Error(`Unsupported presentation IR game kind: ${String(ir.gameKind)}`);
  }
  if (ir.gameKind !== expected.gameKind) {
    throw new Error("Mixed game kinds in presentation IR");
  }
  if (ir.anchor.gameKind !== expected.gameKind || !ir.anchor.canonicalKey) {
    throw new Error("Invalid canonical moment anchor in presentation IR");
  }
  if (expected.disallowPrivate) {
    if (ir.stageKind === "thinking" || ir.timingKind === "thinking" || ir.thinking !== null) {
      throw new Error("Public/Mystery presentation contains private thinking");
    }
    if (ir.containsPrivateEvidence) {
      throw new Error("Public/Mystery presentation contains private evidence");
    }
  }
}
