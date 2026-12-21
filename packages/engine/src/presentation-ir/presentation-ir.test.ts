import { describe, expect, test } from "bun:test";
import {
  PRESENTATION_IR_VERSION,
  buildCanonicalAnchorKey,
  isCanonicalSpeakableCue,
  resolveCanonicalCueBodyText,
  resolveCanonicalCueSpeaker,
  validateCanonicalPresentationCueIR,
  type CanonicalPresentationCueIR,
} from "./index";

describe("@influence/engine/presentation-ir", () => {
  test("builds deterministic canonical anchors across Influence, Werewolf, Puzzler, and openings", () => {
    expect(
      buildCanonicalAnchorKey({ gameKind: "influence", momentId: "pm1:abc", eventSequence: 5 }),
    ).toBe("influence:moment:pm1:abc");
    expect(
      buildCanonicalAnchorKey({ gameKind: "influence", transcriptId: 42, eventSequence: 5 }),
    ).toBe("influence:transcript:42");
    expect(buildCanonicalAnchorKey({ gameKind: "influence", eventSequence: 9 })).toBe(
      "influence:event:9",
    );
    expect(buildCanonicalAnchorKey({ gameKind: "werewolf", cursor: 14 })).toBe(
      "werewolf:cursor:14",
    );
    expect(buildCanonicalAnchorKey({ gameKind: "puzzler", puzzlerMomentId: "event-2-1" })).toBe(
      "puzzler:scene:event-2-1",
    );
    expect(buildCanonicalAnchorKey({ gameKind: "werewolf" })).toBe("werewolf:opening");
  });

  test("resolves speaker, body text, and speakability consistently across speech, thinking, and narrator IRs", () => {
    const thinkingIr: CanonicalPresentationCueIR = {
      version: PRESENTATION_IR_VERSION,
      gameKind: "puzzler",
      stageKind: "puzzler",
      timingKind: "thinking",
      containsPrivateEvidence: true,
      chrome: { showHeaderBar: true, headerLabel: "Aria · Thinking" },
      thinking: {
        actorId: "p1",
        speakerName: "Aria",
        text: "Hold reserve tokens for round two.",
        roleLabel: "Seat 1",
        standalone: true,
      },
      speech: null,
      audioBinding: {
        clipKey: "event-2-1:thinking",
        speakerId: "p1",
        speakerName: "Aria",
        canonicalText: "Hold reserve tokens for round two.",
        role: "thinking",
      },
      anchor: {
        gameKind: "puzzler",
        momentId: "event-2-1:thinking",
        puzzlerMomentId: "event-2-1",
        ordinal: 2,
        canonicalKey: "puzzler:moment:event-2-1:thinking",
      },
    };
    expect(resolveCanonicalCueSpeaker(thinkingIr)).toBe("Aria");
    expect(resolveCanonicalCueBodyText(thinkingIr)).toBe("Hold reserve tokens for round two.");
    expect(isCanonicalSpeakableCue(thinkingIr)).toBe(true);

    const narratorIr: CanonicalPresentationCueIR = {
      version: PRESENTATION_IR_VERSION,
      gameKind: "puzzler",
      stageKind: "puzzler",
      timingKind: "scene",
      containsPrivateEvidence: false,
      chrome: { showHeaderBar: true, headerLabel: "Rules" },
      thinking: null,
      speech: null,
      audioBinding: {
        clipKey: "event-1-1:narrator",
        speakerId: null,
        speakerName: "The House",
        canonicalText: "Bid secretly for priority.",
        role: "narrator",
      },
      anchor: {
        gameKind: "puzzler",
        momentId: "event-1-1:narrator",
        puzzlerMomentId: "event-1-1",
        ordinal: 1,
        canonicalKey: "puzzler:moment:event-1-1:narrator",
      },
    };
    expect(resolveCanonicalCueSpeaker(narratorIr)).toBe("The House");
    expect(resolveCanonicalCueBodyText(narratorIr)).toBe("Bid secretly for priority.");
    expect(isCanonicalSpeakableCue(narratorIr)).toBe(true);
  });

  test("validates game-kind consistency and rejects private thinking/evidence for public/Mystery audiences", () => {
    const privateWerewolfIr: CanonicalPresentationCueIR = {
      version: PRESENTATION_IR_VERSION,
      gameKind: "werewolf",
      stageKind: "werewolf",
      timingKind: "speech",
      containsPrivateEvidence: true,
      chrome: { showHeaderBar: true, headerLabel: "Night 1 · Pack" },
      thinking: null,
      speech: {
        messageId: "ww-1",
        speakerId: "w1",
        speakerName: "Vex",
        text: "Target the seer.",
        isNarrator: false,
      },
      audioBinding: {
        clipKey: "ww-1",
        speakerId: "w1",
        speakerName: "Vex",
        canonicalText: "Target the seer.",
        role: "speech",
      },
      anchor: {
        gameKind: "werewolf",
        cursor: 4,
        canonicalKey: "werewolf:cursor:4",
      },
    };

    expect(() =>
      validateCanonicalPresentationCueIR(privateWerewolfIr, {
        gameKind: "werewolf",
        disallowPrivate: false,
      }),
    ).not.toThrow();

    expect(() =>
      validateCanonicalPresentationCueIR(privateWerewolfIr, {
        gameKind: "werewolf",
        disallowPrivate: true,
      }),
    ).toThrow("private evidence");

    expect(() =>
      validateCanonicalPresentationCueIR(privateWerewolfIr, {
        gameKind: "influence",
        disallowPrivate: false,
      }),
    ).toThrow("Mixed game kinds");
  });
});
