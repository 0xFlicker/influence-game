import { expect, test } from "bun:test";
import {
  assignPlayerVoice,
  GOOGLE_STOCK_VOICES,
  GOOGLE_TTS_MODEL,
  GOOGLE_VOICE_AUDITION_VERSION,
  HOUSE_VOICE,
  isPlayerVoiceId,
  PLAYER_VOICES,
  STOCK_VOICES,
  stockVoiceById,
  VOICE_ASSIGNMENT_VERSION,
  voiceSamplePath,
  XAI_STOCK_VOICES,
  XAI_VOICE_AUDITION_VERSION,
} from "../voice-catalog";

test("the frozen catalog combines xAI and Google studio voices while reserving Helios for the House", () => {
  expect(XAI_STOCK_VOICES).toHaveLength(28);
  expect(GOOGLE_STOCK_VOICES).toHaveLength(30);
  expect(STOCK_VOICES).toHaveLength(58);
  expect(PLAYER_VOICES).toHaveLength(57);
  expect(PLAYER_VOICES.filter(voice => voice.gender === "male")).toHaveLength(34);
  expect(PLAYER_VOICES.filter(voice => voice.gender === "female")).toHaveLength(23);
  expect(GOOGLE_STOCK_VOICES.filter(voice => voice.gender === "male")).toHaveLength(16);
  expect(GOOGLE_STOCK_VOICES.filter(voice => voice.gender === "female")).toHaveLength(14);
  expect(HOUSE_VOICE).toMatchObject({ provider: "xai", voiceId: "helios", origin: "house", assignmentVersion: 1 });
  expect(voiceSamplePath(stockVoiceById("ara")!)).toBe(`/api/agent-profiles/voice-samples/${XAI_VOICE_AUDITION_VERSION}/ara`);
  expect(voiceSamplePath(stockVoiceById("google-zephyr")!)).toBe(`/api/agent-profiles/voice-samples/${GOOGLE_VOICE_AUDITION_VERSION}/google-zephyr`);
  for (const invalid of ["helios", "invented", "ARA", "Zephyr", "google:zephyr", null, {}, 1]) {
    expect(isPlayerVoiceId(invalid)).toBe(false);
    expect(() => assignPlayerVoice("agent-1", null, invalid)).toThrow();
  }
});

test("stable identity chooses deterministically across both providers and respects declared gender", () => {
  const seenProviders = new Set<string>();
  for (const gender of ["male", "female", "non-binary", null] as const) {
    for (let index = 0; index < 100; index++) {
      const identity = `agent-${index}`;
      const assignment = assignPlayerVoice(identity, gender);
      expect(assignment).toEqual(assignPlayerVoice(identity, gender));
      expect(assignment.origin).toBe("automatic");
      expect(assignment.assignmentVersion).toBe(VOICE_ASSIGNMENT_VERSION);
      expect(assignment.voiceId).not.toBe("helios");
      seenProviders.add(assignment.provider);
      if (assignment.provider === "google") {
        expect(assignment.model).toBe(GOOGLE_TTS_MODEL);
        expect(assignment.providerVoiceId).toBe(stockVoiceById(assignment.voiceId)!.providerVoiceId);
      }
      if (gender === "male" || gender === "female") {
        expect(PLAYER_VOICES.find(voice => voice.id === assignment.voiceId)?.gender).toBe(gender);
      }
    }
  }
  expect(seenProviders).toEqual(new Set(["xai", "google"]));
  expect(assignPlayerVoice("agent-1", null)).toEqual(assignPlayerVoice("agent-1", "non-binary"));
  expect(() => assignPlayerVoice(" ", null)).toThrow("stable character identity");
});

test("explicit selection supports both xAI and Google voices across gender labels, and reset restores deterministic choice", () => {
  const initial = assignPlayerVoice("saved-agent", "male");
  const selectedXai = assignPlayerVoice("saved-agent", "male", "ara");
  expect(selectedXai).toMatchObject({ provider: "xai", voiceId: "ara", origin: "selected", seedIdentity: "saved-agent" });

  const selectedGoogle = assignPlayerVoice("saved-agent", "male", "google-zephyr");
  expect(selectedGoogle).toMatchObject({
    provider: "google",
    model: GOOGLE_TTS_MODEL,
    voiceId: "google-zephyr",
    providerVoiceId: "Zephyr",
    origin: "selected",
    seedIdentity: "saved-agent",
  });

  expect(assignPlayerVoice("saved-agent", "male")).toEqual(initial);
  expect(Object.isFrozen(selectedXai)).toBe(true);
  expect(Object.isFrozen(selectedGoogle)).toBe(true);
  expect(Object.isFrozen(PLAYER_VOICES)).toBe(true);
});
