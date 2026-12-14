import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  AUDIO_INLINE_TAGS, AUDIO_WRAPPING_TAGS, VOCAL_CUE_TOKENS, VOICE_DIRECTION_MAX_STYLE_CHARS, VOICE_DIRECTION_PRESETS,
  audioDeliveryGuidance, buildAudioClipRecipe, buildGeminiBatchSpeechPart, buildGeminiInteractionsSpeechPart,
  compileAudioDelivery, compileGeminiAudioDelivery, decodeAudioClipDirection, normalizeAudioDelivery,
  normalizeAudioPayload, validateAudioClipDirection, type AudioDeliveryContext, type AudioSourceLineContract,
} from "../audio-delivery";
import { assignPlayerVoice, HOUSE_VOICE } from "../voice-catalog";

describe("audio delivery normalization", () => {
  test("separates clean dialogue from delivery without rewriting words or whitespace", () => {
    const source = "  <soft>I trust <emphasis>Ada</emphasis>.</soft> [pause] Do you?\n";
    const result = normalizeAudioDelivery(source);
    expect(result.sourceText).toBe(source);
    expect(result.cleanText).toBe("  I trust Ada.  Do you?\n");
    expect(result.taggedText).toBe(source);
    expect(result.annotations).toEqual([
      { kind: "wrap", tag: "soft", textStart: 2, textEnd: 14 },
      { kind: "wrap", tag: "emphasis", textStart: 10, textEnd: 13 },
      { kind: "inline", tag: "pause", textStart: 15 },
    ]);
    expect(result.diagnostics).toEqual([]);
  });

  for (const tag of AUDIO_WRAPPING_TAGS) {
    test(`retains supported ${tag} delivery in thinking annotations while enforcing outer pitch envelope`, () => {
      const result = compileAudioDelivery(`<${tag}>Why Ada?</${tag}>`, "thinking");
      expect(result.cleanText).toBe("Why Ada?");
      expect(result.taggedText).toBe(`<${tag}>Why Ada?</${tag}>`);
      if (tag === "higher-pitch" || tag === "lower-pitch") {
        expect(result.synthesisText).toBe("<higher-pitch>Why Ada?</higher-pitch>");
      } else {
        expect(result.synthesisText).toBe(`<higher-pitch><${tag}>Why Ada?</${tag}></higher-pitch>`);
      }
      expect(result.diagnostics).toEqual([]);
    });
  }
  for (const tag of AUDIO_INLINE_TAGS) {
    test(`retains supported ${tag} expression but removes it from clean text`, () => {
      const result = normalizeAudioDelivery(`Wait[${tag}]Ada.`);
      expect(result.cleanText).toBe("WaitAda.");
      expect(result.taggedText).toBe(`Wait[${tag}]Ada.`);
      expect(result.annotations).toEqual([{ kind: "inline", tag, textStart: 4 }]);
    });
  }

  test("preserves unknown square brackets, math and escaped examples", () => {
    const source = "[Ada] [unknown] [a thoughtful aside] <3 &lt;soft&gt; 2 < 3 > 1";
    const result = normalizeAudioDelivery(source);
    expect(result.cleanText).toBe(source);
    expect(result.annotations).toEqual([]);
  });

  test.each([
    ["<warm>Haiku, quite the elegant puzzle.</warm>", "Haiku, quite the elegant puzzle."],
    ["<voice:tone mood=\"a > b\"><WARM>🐺Ada</WARM></voice:tone><br/>", "🐺Ada"],
    ["<tag_2 x='a > b'>A</tag_2><tag.name />B", "AB"],
    ["<warm>A<soft>B</soft></warm>[unknown]", "AB[unknown]"],
  ])("strips unsupported XML while preserving speech and evidence: %s", (source, clean) => {
    const result = compileAudioDelivery(source, "speech");
    expect(result.sourceText).toBe(source);
    expect(result.cleanText).toBe(clean);
    expect(result.synthesisText).toBe(source.includes("<soft>") ? "A<soft>B</soft>[unknown]" : clean);
    expect(result.diagnostics.some(item => item.code === "unsupported-control")).toBe(true);
    expect(result.sourceMap.map(span => source.slice(span.sourceStart, span.sourceEnd)).join("")).toBe(clean);
    for (const span of result.sourceMap) {
      expect(source.slice(span.sourceStart, span.sourceEnd)).toBe(clean.slice(span.textStart, span.textEnd));
    }
    expect(normalizeAudioDelivery(result.synthesisText).cleanText).toBe(clean);
  });

  test("maps Unicode and repeated words back to their exact original spans", () => {
    const source = "🐺<soft>é e\u0301</soft>[sigh]🐺é";
    const result = normalizeAudioDelivery(source);
    expect(result.cleanText).toBe("🐺é e\u0301🐺é");
    expect(result.annotations[0]).toEqual({ kind: "wrap", tag: "soft", textStart: 2, textEnd: 6 });
    let end = 0;
    for (const span of result.sourceMap) {
      expect(span.textStart).toBe(end);
      expect(source.slice(span.sourceStart, span.sourceEnd)).toBe(result.cleanText.slice(span.textStart, span.textEnd));
      end = span.textEnd;
    }
    expect(end).toBe(result.cleanText.length);
  });

  test("removes identical nesting, retaining distinct tags and disjoint spans", () => {
    const source = "<higher-pitch>A <soft><higher-pitch>B</higher-pitch></soft> C</higher-pitch> <higher-pitch>D</higher-pitch>";
    const result = normalizeAudioDelivery(source);
    expect(result.taggedText).toBe("<higher-pitch>A <soft>B</soft> C</higher-pitch> <higher-pitch>D</higher-pitch>");
    expect(result.annotations.map(annotation => annotation.tag)).toEqual(["higher-pitch", "soft", "higher-pitch"]);
    expect(result.diagnostics.map(diagnostic => diagnostic.code)).toEqual(["duplicate-wrapper"]);
  });

  test.each([
    ["<soft>Hello", "Hello", "Hello"],
    ["Hello</soft>", "Hello", "Hello"],
    ["<soft>A<emphasis>B</soft>C</emphasis>", "ABC", "<soft>AB</soft>C"],
    ["<soft voice='helios'>Hi</soft>", "Hi", "Hi"],
    ["<SOFT>Hi</SOFT>", "Hi", "Hi"],
    ["Hi[pause length=100] there", "Hi there", "Hi there"],
    ["<soft></soft>A", "A", "A"],
    ["[soft]A[/soft]", "A", "A"],
    ["<pause>A", "A", "A"],
    ["A<soft", "A", "A"],
    ["A[pause", "A", "A"],
  ])("handles unusable controls without throwing: %s", (source, clean, tagged) => {
    const result = normalizeAudioDelivery(source);
    expect(result.cleanText).toBe(clean);
    expect(result.taggedText).toBe(tagged);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(normalizeAudioDelivery(result.taggedText).taggedText).toBe(tagged);
  });

  test("does not reject or overflow on deeply nested or long valid text", () => {
    const words = "I am still listening. ".repeat(10_000);
    const result = normalizeAudioDelivery("<soft>".repeat(20_000) + words + "</soft>".repeat(20_000));
    expect(result.cleanText).toBe(words);
    expect(result.taggedText).toBe(`<soft>${words}</soft>`);
    expect(result.annotations).toHaveLength(1);
  });
});

describe("context-specific delivery compilation", () => {
  test.each([
    ["speech", "Plain words", null],
    ["night-speech", "<soft>Plain words</soft>", "soft"],
    ["thinking", "<higher-pitch>Plain words</higher-pitch>", "higher-pitch"],
    ["night-thinking", "<lower-pitch>Plain words</lower-pitch>", "lower-pitch"],
  ] as const)("compiles %s with deterministic outer envelopes", (context, expected, fallback) => {
    const result = compileAudioDelivery("Plain words", context);
    expect(result.synthesisText).toBe(expected);
    expect(result.fallbackTag).toBe(fallback);
    expect(result.annotations).toEqual([]);
  });

  test("enforces hushed night-speech envelope unless already wrapped in whisper", () => {
    const source = "<soft>It was <emphasis>Ada</emphasis>.</soft>[pause]";
    expect(compileAudioDelivery(source, "night-speech").synthesisText)
      .toBe("<soft>It was <emphasis>Ada</emphasis>.[pause]</soft>");
    expect(compileAudioDelivery("<loud>Ada!</loud>", "night-speech").synthesisText)
      .toBe("<soft>Ada!</soft>");
    const whispered = "<whisper>Take <emphasis>Echo</emphasis> tonight.</whisper>[sigh]";
    const whisperResult = compileAudioDelivery(whispered, "night-speech");
    expect(whisperResult.fallbackTag).toBeNull();
    expect(whisperResult.synthesisText).toBe(whispered);
  });

  test("strips conflicting inner pitch wraps in thinking and outer-wraps full thought", () => {
    const source = "Maybe <higher-pitch>Ada</higher-pitch> or <lower-pitch>Echo</lower-pitch> knows.";
    const result = compileAudioDelivery(source, "thinking");
    expect(result.fallbackTag).toBe("higher-pitch");
    expect(result.synthesisText).toBe("<higher-pitch>Maybe Ada or Echo knows.</higher-pitch>");
  });

  test("night thinking strips conflicting inner pitch wraps while preserving non-pitch modifiers", () => {
    const source = "<higher-pitch>Why?</higher-pitch><soft>Ask Ada.</soft>[sigh]";
    const result = compileAudioDelivery(source, "night-thinking");
    expect(result.synthesisText).toBe("<lower-pitch>Why?<soft>Ask Ada.</soft>[sigh]</lower-pitch>");
    expect(result.cleanText).toBe("Why?Ask Ada.");
    expect(result.fallbackTag).toBe("lower-pitch");
  });

  test("unusable preferred tags do not prevent the thinking fallback", () => {
    const result = compileAudioDelivery("<higher-pitch>Why?", "thinking");
    expect(result.synthesisText).toBe("<higher-pitch>Why?</higher-pitch>");
    expect(result.diagnostics[0]?.code).toBe("unmatched-control");
    expect(compileAudioDelivery("<higher-pitch> </higher-pitch>Why?", "thinking").synthesisText)
      .toBe("<higher-pitch> Why?</higher-pitch>");
  });

  test("empty speech or thinking does not invent words or an outer wrapper", () => {
    for (const source of ["", "  ", "<higher-pitch></higher-pitch>", "[pause]"]) {
      expect(compileAudioDelivery(source, "thinking").fallbackTag).toBeNull();
      expect(compileAudioDelivery(source, "night-speech").fallbackTag).toBeNull();
    }
  });

  test("normalization and compilation are idempotent for every context", () => {
    const examples = [
      "A", "<soft><soft>A</soft>B</soft>", "<soft>A<emphasis>B</soft>C</emphasis>",
      "<higher-pitch>A</higher-pitch>[pause]B", "<lower-pitch>[laugh]A</lower-pitch>",
      "<whisper>Quietly <loud>now</loud>.</whisper>",
    ];
    for (const context of ["speech", "night-speech", "thinking", "night-thinking"] satisfies AudioDeliveryContext[]) {
      for (const source of examples) {
        const first = compileAudioDelivery(source, context);
        const second = compileAudioDelivery(first.synthesisText, context);
        expect(second.synthesisText).toBe(first.synthesisText);
        expect(second.cleanText).toBe(first.cleanText);
      }
    }
  });

  test("guidance is phase-invariant across day and night and keeps machine-interpreted fields out of scope", () => {
    expect(audioDeliveryGuidance(false)).toBe(audioDeliveryGuidance(true));
    expect(audioDeliveryGuidance()).toBe(audioDeliveryGuidance(false));
    expect(audioDeliveryGuidance()).not.toContain("Prefer <higher-pitch>");
    expect(audioDeliveryGuidance()).not.toContain("Prefer <soft>");
    expect(audioDeliveryGuidance()).toContain("<whisper>...</whisper>");
    expect(audioDeliveryGuidance()).toContain("Do not put tags in IDs, targets, votes");
  });
});


test("schema-owned paths clean nested speech without interpreting decision fields", () => {
  const original = { target: "<soft>Ada</soft>", thinking: "<emphasis>Be careful.</emphasis>",
    whispers: [{ to: "Ada", text: "<soft>Hello.</soft>" }], strategy: { note: "unchanged" } };
  const result = normalizeAudioPayload(original, { fields: ["thinking", "whispers.*.text"], nighttime: true });
  expect(result.value).toEqual({ ...original, thinking: "Be careful.", whispers: [{ to: "Ada", text: "Hello." }] });
  expect(original.whispers[0]!.text).toBe("<soft>Hello.</soft>");
  expect(result.audioDelivery.fields.map(field => field.path)).toEqual([["thinking"], ["whispers", "0", "text"]]);
  expect(result.audioDelivery.fields[0]!.delivery.synthesisText).toBe("<lower-pitch><emphasis>Be careful.</emphasis></lower-pitch>");
  expect(result.audioDelivery.fields[1]!.delivery.context).toBe("night-speech");
});

describe("Gemini audio delivery compiler", () => {
  test("translates inline cues to Gemini vocal bursts and folds wrappers + context into style without leaking xAI XML", () => {
    const compiled = compileGeminiAudioDelivery(
      "<whisper>[sigh] Stay quiet.[pause] Trust no one.[hum-tune]</whisper>",
      "night-speech",
    );
    expect(compiled.cleanText).toBe(" Stay quiet. Trust no one.");
    expect(compiled.text).toBe("<sigh> Stay quiet. <short pause> Trust no one.");
    expect(compiled.text).not.toContain("<whisper>");
    expect(compiled.text).not.toContain("[hum-tune]");
    expect(compiled.style).toBe("whispering urgently");
  });

  test("maps xAI-compiled thinking and night-thinking synthesis text cleanly without duplicate pitch directions", () => {
    const dayThought = compileAudioDelivery("Wait [chuckle] she voted for Marcus?", "thinking");
    const geminiDay = compileGeminiAudioDelivery(dayThought.synthesisText, "thinking");
    expect(geminiDay.text).toBe("Wait <chuckle> she voted for Marcus?");
    expect(geminiDay.style).toBe("quiet internal monologue, slightly higher pitch");

    const nightThought = compileAudioDelivery("<slow>Keep calm.[long-pause] Hold the line.</slow>", "night-thinking");
    const geminiNight = compileGeminiAudioDelivery(nightThought.synthesisText, "night-thinking");
    expect(geminiNight.text).toBe("Keep calm. <long pause> Hold the line.");
    expect(geminiNight.style).toBe("hushed nighttime internal monologue, lower pitch, tense; speaking slowly");
  });

  test("keeps neutral speech style null and handles empty content safely", () => {
    const plain = compileGeminiAudioDelivery("I vote for Sera.", "speech");
    expect(plain.text).toBe("I vote for Sera.");
    expect(plain.style).toBeNull();

    const empty = compileGeminiAudioDelivery("  ", "thinking");
    expect(empty.style).toBeNull();
    expect(empty.text).toBe("  ");
  });
});

describe("Audio clip direction & canonical text lock", () => {
  const acceptedText = "I trust Ada. Do you?";

  test("exports bounded presets and cue tokens aligned with existing audio-delivery vocabulary", () => {
    expect(VOICE_DIRECTION_MAX_STYLE_CHARS).toBe(280);
    expect(VOICE_DIRECTION_PRESETS.length).toBeGreaterThanOrEqual(6);
    for (const preset of VOICE_DIRECTION_PRESETS) {
      expect(preset.style.length).toBeGreaterThan(0);
      expect(preset.style.length).toBeLessThanOrEqual(VOICE_DIRECTION_MAX_STYLE_CHARS);
      expect(validateAudioClipDirection({ style: preset.style }, acceptedText)).toEqual({ style: preset.style });
    }
    expect(VOCAL_CUE_TOKENS.length).toBeGreaterThan(0);
    for (const cue of VOCAL_CUE_TOKENS) {
      if (cue.kind === "inline") {
        expect((AUDIO_INLINE_TAGS as readonly string[]).includes(cue.xaiTag)).toBe(true);
        expect(cue.geminiToken).toBe(cue.token);
        const withCue = `I trust Ada. ${cue.token} Do you?`;
        expect(validateAudioClipDirection({ vocalCuesText: withCue }, acceptedText)).toEqual({
          vocalCuesText: withCue,
        });
      } else {
        expect((AUDIO_WRAPPING_TAGS as readonly string[]).includes(cue.xaiTag)).toBe(true);
        const wrapped = `<${cue.xaiTag}>I trust Ada.</${cue.xaiTag}> Do you?`;
        expect(validateAudioClipDirection({ vocalCuesText: wrapped }, acceptedText)).toEqual({
          vocalCuesText: wrapped,
        });
      }
    }
  });

  test("returns undefined when direction is omitted or all fields are empty/whitespace", () => {
    expect(validateAudioClipDirection(undefined, acceptedText)).toBeUndefined();
    expect(validateAudioClipDirection({}, acceptedText)).toBeUndefined();
    expect(validateAudioClipDirection({ style: "   ", vocalCuesText: "  " }, acceptedText)).toBeUndefined();
    expect(decodeAudioClipDirection({ style: "", vocalCuesText: "  " })).toBeUndefined();
  });

  test("rejects control chars, oversized styles, invalid voices, unsupported tags, and any altered words", () => {
    // Control chars and length cap in style
    expect(() => validateAudioClipDirection({ style: "heated\nline" }, acceptedText)).toThrow(/control/i);
    expect(() => validateAudioClipDirection({ style: "heated\u0000" }, acceptedText)).toThrow(/control/i);
    expect(() => validateAudioClipDirection({ style: "a".repeat(VOICE_DIRECTION_MAX_STYLE_CHARS + 1) }, acceptedText)).toThrow("280");
    expect(validateAudioClipDirection({ style: "a".repeat(VOICE_DIRECTION_MAX_STYLE_CHARS) }, acceptedText)?.style).toHaveLength(280);

    // Invalid voiceId
    expect(() => decodeAudioClipDirection({ voiceId: "not-a-voice" })).toThrow(/Unknown stock voice/i);
    expect(decodeAudioClipDirection({ voiceId: "google-kore" })).toEqual({ voiceId: "google-kore" });

    // Unknown/extra fields
    expect(() => decodeAudioClipDirection({ extra: "nope" })).toThrow(/Invalid audio clip direction field/i);

    // Disallowed control chars in vocalCuesText
    expect(() => validateAudioClipDirection({ vocalCuesText: "I trust Ada.\u0007 Do you?" }, acceptedText)).toThrow(/control/i);

    // Unsupported or malformed tags in vocalCuesText
    for (const badTag of [
      "I trust Ada. <angry> Do you?",
      "I trust Ada. <gasp> Do you?",
      "I trust Ada. <SIGH> Do you?",
      "<whisper>I trust Ada. Do you?",
      "<whisper></whisper>I trust Ada. Do you?",
      "I trust Ada. <short pause attr='1'> Do you?",
      "I trust Ada. [unknown-cue] Do you?",
    ]) {
      expect(() => validateAudioClipDirection({ vocalCuesText: badTag }, acceptedText)).toThrow();
    }

    // Immutable canonical words lock: reject added, deleted, reordered, re-cased, or punctuation-edited words
    for (const mutated of [
      "I really trust Ada. Do you?",
      "I trust Ada.",
      "I trust Bob. Do you?",
      "i trust ada. do you?",
      "I trust Ada! Do you?",
      "I trust Ada. Do you? <sigh> Really?",
      "<sigh>",
    ]) {
      expect(() => validateAudioClipDirection({ vocalCuesText: mutated }, acceptedText)).toThrow(/exact accepted words/i);
    }
  });

  test("compiles Gemini speech_metadata.style / Batch speechMetadata.style and xAI XML tags from direction", () => {
    const direction = {
      style: "heated, confrontational, rising tension",
      vocalCuesText: "<sigh> I trust <whisper>Ada.</whisper> <short pause> Do you?",
    };

    const gemini = compileGeminiAudioDelivery(acceptedText, "speech", direction);
    expect(gemini.text).toBe("<sigh> I trust Ada. <short pause> Do you?");
    expect(gemini.text).not.toContain("<whisper>");
    expect(gemini.style).toBe("heated, confrontational, rising tension; whispering");

    expect(buildGeminiInteractionsSpeechPart(gemini)).toEqual({
      type: "text",
      text: "<sigh> I trust Ada. <short pause> Do you?",
      annotations: [{ type: "speech_metadata", style: "heated, confrontational, rising tension; whispering" }],
    });
    expect(buildGeminiBatchSpeechPart(gemini)).toEqual({
      text: "<sigh> I trust Ada. <short pause> Do you?",
      speechMetadata: { style: "heated, confrontational, rising tension; whispering" },
    });

    // Composes with context styles without dropping producer direction
    const geminiThinking = compileGeminiAudioDelivery(acceptedText, "thinking", {
      style: "paranoid, racing thoughts",
      vocalCuesText: "I trust Ada. <long pause> Do you?",
    });
    expect(geminiThinking.text).toBe("I trust Ada. <long pause> Do you?");
    expect(geminiThinking.style).toBe("paranoid, racing thoughts; quiet internal monologue, slightly higher pitch");

    // Neutral speech without direction omits speech_metadata / speechMetadata cleanly
    const neutral = compileGeminiAudioDelivery(acceptedText, "speech");
    expect(buildGeminiInteractionsSpeechPart(neutral)).toEqual({ type: "text", text: acceptedText });
    expect(buildGeminiBatchSpeechPart(neutral)).toEqual({ text: acceptedText });

    // xAI compilation maps Gemini inline cues to xAI bracket tags and preserves wrappers + outer envelope
    const xaiSpeech = compileAudioDelivery(acceptedText, "speech", direction);
    expect(xaiSpeech.synthesisText).toBe("[sigh] I trust <whisper>Ada.</whisper> [pause] Do you?");

    const xaiThinking = compileAudioDelivery(acceptedText, "thinking", {
      vocalCuesText: "I trust Ada. <long pause> Do you? <chuckle>",
    });
    expect(xaiThinking.synthesisText).toBe("<higher-pitch>I trust Ada. [long-pause] Do you? [chuckle]</higher-pitch>");
  });

  test("preserves 100% byte-identical default delivery output and recipeHash when direction is omitted or empty", () => {
    const hashJson = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const line: AudioSourceLineContract = {
      momentId: "pm1:round-1:speech-1",
      speakerId: "player-1",
      text: "Stay quiet. Trust no one.",
      synthesisText: compileAudioDelivery("<whisper>[sigh] Stay quiet.[pause] Trust no one.</whisper>", "night-speech").synthesisText,
      context: "night-speech",
      eventSequence: 12,
      audiences: ["public"],
    };
    const voice = assignPlayerVoice("agent-1", "female", "google-kore");

    const legacyRecipe = {
      ...line,
      version: 1 as const,
      voice,
      codec: "mp3" as const,
      sampleRate: 44100 as const,
      bitRate: 192000 as const,
    };
    const builtDefault = buildAudioClipRecipe(line, voice);
    const builtEmptyDir = buildAudioClipRecipe(line, voice, { style: "   ", vocalCuesText: "  " });

    expect(Object.keys(builtDefault)).toEqual(Object.keys(legacyRecipe));
    expect("direction" in builtDefault).toBe(false);
    expect(JSON.stringify(builtDefault)).toBe(JSON.stringify(legacyRecipe));
    expect(hashJson(builtDefault)).toBe(hashJson(legacyRecipe));
    expect(hashJson(builtEmptyDir)).toBe(hashJson(legacyRecipe));

    // Delivery outputs with omitted vs empty direction are identical
    expect(compileAudioDelivery(line.synthesisText, line.context, {})).toEqual(
      compileAudioDelivery(line.synthesisText, line.context),
    );
    expect(compileGeminiAudioDelivery(line.synthesisText, line.context, { style: "  " })).toEqual(
      compileGeminiAudioDelivery(line.synthesisText, line.context),
    );

    // Non-empty direction produces a distinct recipeHash and compiles directed synthesisText
    const directed = buildAudioClipRecipe(line, HOUSE_VOICE, {
      style: "dry, flat, deadpan",
      vocalCuesText: "Stay quiet. <long pause> Trust no one.",
    });
    expect(directed.direction).toEqual({
      style: "dry, flat, deadpan",
      vocalCuesText: "Stay quiet. <long pause> Trust no one.",
    });
    expect(directed.synthesisText).toBe("<soft>Stay quiet. [long-pause] Trust no one.</soft>");
    expect(hashJson(directed)).not.toBe(hashJson(legacyRecipe));
  });
});
