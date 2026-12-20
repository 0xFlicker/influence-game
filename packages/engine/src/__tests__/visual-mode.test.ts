import { describe, expect, it } from "bun:test";
import { Phase } from "../types";
import {
  DEFAULT_VISUAL_FALLBACK_TRIGGER,
  DEFAULT_VISUAL_IMAGE_MODEL,
  VISUAL_ROOMS,
  assertVisualAnchors,
  defaultVisualFallbackImageModel,
  latestSceneCues,
  mingleVisualRoom,
  parseVisualFallbackImageModelId,
  parseVisualFallbackTrigger,
  resolveVisualFallbackConfig,
  visualFallbackImageModelOptions,
  visualImageModelSupportsNativeAlpha,
  visualRoomForPhase,
  type AcceptedVisualScene,
  type VisualPlayerAnchor,
} from "../visual-mode";

const anchor: VisualPlayerAnchor = { playerId: "a", label: 1, confidence: "clear", head: { x: .2, y: .3, width: .1, height: .1 } };

describe("visual scenes", () => {
  it("has stable five-room Mingle identities and no implicit default room", () => {
    expect(Object.keys(VISUAL_ROOMS)).toHaveLength(9);
    expect(mingleVisualRoom(4)).toBe("mingle-4");
    expect(mingleVisualRoom(5)).toBe("mingle-5");
    expect(visualRoomForPhase(Phase.FORMAT_MINGLE, 5)).toBe("mingle-5");
    for (const invalid of [0, 6, 1.5, NaN]) expect(() => mingleVisualRoom(invalid)).toThrow();
    expect(() => visualRoomForPhase(Phase.FORMAT_MINGLE)).toThrow();
  });

  it("never generates scenes for portraits or procedural phases", () => {
    for (const phase of [Phase.INTRODUCTION, Phase.VOTE, Phase.FORMAT_RESOLVE, Phase.DIARY_ROOM, Phase.JURY_VOTE, Phase.END]) {
      expect(visualRoomForPhase(phase)).toBeNull();
    }
    expect(visualRoomForPhase(Phase.LOBBY)).toBe("lobby");
    expect(visualRoomForPhase(Phase.PLEA, undefined, "reckoning")).toBe("lobby");
    expect(visualRoomForPhase(Phase.LOBBY, undefined, "tribunal")).toBe("tribunal");
    expect(visualRoomForPhase(Phase.DEFENSE)).toBe("tribunal");
    expect(visualRoomForPhase(Phase.JURY_QUESTIONS)).toBe("finals");
  });

  it("rejects partial, ambiguous, duplicated or out-of-bounds localization", () => {
    expect(() => assertVisualAnchors([anchor], ["a"])).not.toThrow();
    expect(() => assertVisualAnchors([anchor], ["a", "b"])).toThrow();
    expect(() => assertVisualAnchors([anchor, anchor], ["a", "b"])).toThrow();
    expect(() => assertVisualAnchors([{ ...anchor, confidence: "uncertain" }], ["a"])).toThrow();
    expect(() => assertVisualAnchors([{ ...anchor, head: { ...anchor.head, x: .95 } }], ["a"])).toThrow();
    expect(() => assertVisualAnchors([{ ...anchor, head: { ...anchor.head, y: NaN } }], ["a"])).toThrow();
  });

  it("shares only latest cues of current occupants in the accepted scene", () => {
    const scene: AcceptedVisualScene = { id: "scene-2", roomId: "mingle-1", version: 2, imageUrl: "clean", annotatedImageUrl: "numbered", participantIds: ["a"], anchors: [anchor] };
    const cue = "Looks down. Quiet.";
    const records = [
      { sceneId: "scene-1", playerId: "a", turnId: "1", cue },
      { sceneId: "scene-2", playerId: "b", turnId: "2", cue },
      { sceneId: "scene-2", playerId: "a", turnId: "3", cue },
      { sceneId: "scene-2", playerId: "a", turnId: "4", cue },
    ];
    expect(latestSceneCues(scene, records)).toEqual([records[3]!]);
  });

  it("avoids moderation-prone phrasing in room directions and validates cross-provider fallback config", () => {
    for (const room of Object.values(VISUAL_ROOMS)) {
      expect(room.direction.toLowerCase()).not.toContain("intimate");
    }
    expect(VISUAL_ROOMS.tribunal.version).toBe(2);
    expect(VISUAL_ROOMS.tribunal.sections.map((section) => section.id)).toEqual(["tribunal-arc"]);
    expect(VISUAL_ROOMS.tribunal.direction.toLowerCase()).toContain("no coffee table");
    expect(VISUAL_ROOMS.tribunal.direction.toLowerCase()).toContain("matte charcoal");

    expect(DEFAULT_VISUAL_IMAGE_MODEL).toBe("google:gemini-nano-banana-3");
    expect(visualImageModelSupportsNativeAlpha("google:gemini-nano-banana-3")).toBe(true);
    expect(visualImageModelSupportsNativeAlpha("openai:gpt-image-2.6")).toBe(true);
    expect(visualImageModelSupportsNativeAlpha("google:gemini-nano-banana-2.1")).toBe(false);
    expect(visualImageModelSupportsNativeAlpha("google:gemini-3-pro-image")).toBe(false);

    expect(defaultVisualFallbackImageModel("openai:gpt-image-2.6")).toBe("google:gemini-nano-banana-3");
    expect(defaultVisualFallbackImageModel("google:gemini-nano-banana-3")).toBe("openai:gpt-image-2.6");
    expect(defaultVisualFallbackImageModel("google:gemini-nano-banana-2.1")).toBe("openai:gpt-image-2.6");
    expect(defaultVisualFallbackImageModel("google:gemini-3-pro-image")).toBe("openai:gpt-image-2.6");

    expect(visualFallbackImageModelOptions("openai:gpt-image-2.6").map((option) => option.id)).toEqual([
      "google:gemini-nano-banana-3",
      "google:gemini-nano-banana-2.1",
      "google:gemini-3-pro-image",
      "none",
    ]);
    expect(visualFallbackImageModelOptions("google:gemini-nano-banana-3").map((option) => option.id)).toEqual([
      "openai:gpt-image-2.6",
      "none",
    ]);
    expect(visualFallbackImageModelOptions("google:gemini-nano-banana-2.1").map((option) => option.id)).toEqual([
      "openai:gpt-image-2.6",
      "none",
    ]);

    expect(parseVisualFallbackImageModelId(undefined, "google:gemini-nano-banana-3")).toBeUndefined();
    expect(parseVisualFallbackImageModelId("none", "google:gemini-nano-banana-3")).toBe("none");
    expect(parseVisualFallbackImageModelId("openai:gpt-image-2.6", "google:gemini-nano-banana-3")).toBe("openai:gpt-image-2.6");
    expect(parseVisualFallbackImageModelId("google:gemini-3-pro-image", "openai:gpt-image-2.6")).toBe("google:gemini-3-pro-image");
    expect(() => parseVisualFallbackImageModelId("google:gemini-3-pro-image", "google:gemini-nano-banana-3")).toThrow("different provider");
    expect(() => parseVisualFallbackImageModelId("xai:grok", "openai:gpt-image-2.6")).toThrow("supported fallback visual image model");

    expect(parseVisualFallbackTrigger("availability_only")).toBe("availability_only");
    expect(parseVisualFallbackTrigger("availability_and_moderation")).toBe("availability_and_moderation");
    expect(() => parseVisualFallbackTrigger("always")).toThrow("supported visual fallback trigger");

    expect(resolveVisualFallbackConfig({})).toEqual({
      model: "openai:gpt-image-2.6",
      trigger: DEFAULT_VISUAL_FALLBACK_TRIGGER,
    });
    expect(resolveVisualFallbackConfig({ visualImageModel: "google:gemini-nano-banana-2.1" })).toEqual({
      model: "openai:gpt-image-2.6",
      trigger: DEFAULT_VISUAL_FALLBACK_TRIGGER,
    });
    expect(resolveVisualFallbackConfig({
      visualImageModel: "openai:gpt-image-2.6",
      visualFallbackImageModel: "google:gemini-3-pro-image",
      visualFallbackTrigger: "availability_only",
    })).toEqual({
      model: "google:gemini-3-pro-image",
      trigger: "availability_only",
    });
    expect(resolveVisualFallbackConfig({
      visualImageModel: "google:gemini-nano-banana-3",
      visualFallbackImageModel: "none",
    })).toEqual({
      model: "none",
      trigger: DEFAULT_VISUAL_FALLBACK_TRIGGER,
    });
    // Switching primary model to match an old stored fallback model resolves cleanly to the opposite provider.
    expect(resolveVisualFallbackConfig({
      visualImageModel: "openai:gpt-image-2.6",
      visualFallbackImageModel: "openai:gpt-image-2.6",
    })).toEqual({
      model: "google:gemini-nano-banana-3",
      trigger: DEFAULT_VISUAL_FALLBACK_TRIGGER,
    });
  });
});

import { decodeVisualLocalization } from "../visual-localization";

describe("exact scene localization", () => {
  const valid = { count: 1, anchors: [anchor] };
  it("accepts exact observations and rejects non-JSON, wrappers, missing and extra fields", () => {
    expect(decodeVisualLocalization(JSON.stringify(valid), ["a"])).toEqual(valid);
    for (const raw of ["not json", "{}", `\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``, JSON.stringify({ ...valid, extra: true }), JSON.stringify({ anchors: [anchor] }), JSON.stringify({ count: 2, anchors: [anchor] })]) {
      expect(() => decodeVisualLocalization(raw, ["a"])).toThrow();
    }
  });
});
