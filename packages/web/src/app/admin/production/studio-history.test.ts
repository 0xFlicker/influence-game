import { describe, expect, test } from "bun:test";
import type { ProductionRecipe } from "@influence/engine/production-moments";
import type { ProductionPresentationSettings } from "@influence/engine/production-moments/settings";
import { parseTimingProfile } from "@/lib/replay-export/timing";
import {
  STUDIO_HISTORY_CAPACITY,
  areStudioRecipesEqual,
  areStudioSettingsEqual,
  areStudioTagsEqual,
  canRedo,
  canUndo,
  clearStudioHistory,
  computeUniformBulkTagPatch,
  createStudioHistory,
  peekRedo,
  peekUndo,
  pushStudioHistory,
  stepRedo,
  stepUndo,
  type StudioTagChange,
} from "./studio-history";

const baseRecipe: ProductionRecipe = {
  mode: "recipe",
  thinking: true,
  base: "full",
  policies: {
    thinking: { mode: "any", labels: ["smart", "fourth_wall"] },
    speech: { mode: "all" },
  },
};

const baseSettings: ProductionPresentationSettings = {
  width: 1280,
  height: 720,
  fps: 30,
  reducedMotion: false,
  music: true,
  volume: 0.3,
  profile: parseTimingProfile(),
};

describe("Studio 100-step undo/redo history manager", () => {
  test("pushes recipe, settings, and tag entries, skips no-ops, and clones immutably", () => {
    let history = createStudioHistory();
    expect(history.capacity).toBe(100);
    expect(STUDIO_HISTORY_CAPACITY).toBe(100);
    expect(canUndo(history)).toBe(false);
    expect(canRedo(history)).toBe(false);

    // No-op recipe / settings / tags are ignored
    history = pushStudioHistory(history, {
      kind: "recipe",
      label: "No-op",
      before: baseRecipe,
      after: structuredClone(baseRecipe),
    });
    history = pushStudioHistory(history, {
      kind: "settings",
      label: "No-op",
      before: baseSettings,
      after: { ...baseSettings },
    });
    history = pushStudioHistory(history, {
      kind: "tags",
      label: "No-op",
      changes: [{ momentId: "m1", before: { "label.smart": "true" }, after: { "label.smart": "true" } }],
    });
    expect(canUndo(history)).toBe(false);

    // Push a recipe edit and mutate the source array afterward to verify isolation
    const mutableExcludeIds = ["m1"];
    const mutableAfter: ProductionRecipe = { ...baseRecipe, excludeIds: mutableExcludeIds };
    history = pushStudioHistory(history, {
      kind: "recipe",
      label: "Exclude 1 beat",
      before: baseRecipe,
      after: mutableAfter,
    });
    mutableExcludeIds.push("mutated-externally");

    expect(canUndo(history)).toBe(true);
    expect(peekUndo(history)?.label).toBe("Exclude 1 beat");

    // Push a settings edit (trim range + aspect ratio)
    const portraitSettings: ProductionPresentationSettings = {
      ...baseSettings,
      width: 720,
      height: 1280,
      range: { fromFrame: 30, untilFrame: 240 },
    };
    history = pushStudioHistory(history, {
      kind: "settings",
      label: "Aspect ratio 9:16",
      before: baseSettings,
      after: portraitSettings,
    });

    // Push a bulk tag edit where 1 of 3 beats already had the tag (only 2 changed beats recorded)
    history = pushStudioHistory(history, {
      kind: "tags",
      label: "Tag 2 beats as Smart",
      changes: [
        { momentId: "m1", before: { "label.smart": "true" }, after: { "label.smart": "true" } },
        { momentId: "m2", before: {}, after: { "label.smart": "true" } },
        { momentId: "m3", before: { note: "keep" }, after: { note: "keep", "label.smart": "true" } },
      ],
    });
    expect(history.past).toHaveLength(3);

    // Step undo 3 -> 2 -> 1
    const u1 = stepUndo(history)!;
    expect(u1.entry.kind).toBe("tags");
    if (u1.entry.kind === "tags") {
      expect(u1.entry.changes.map((c) => c.momentId)).toEqual(["m2", "m3"]);
    }
    expect(canRedo(u1.state)).toBe(true);
    expect(peekRedo(u1.state)?.label).toBe("Tag 2 beats as Smart");

    const u2 = stepUndo(u1.state)!;
    expect(u2.entry.kind).toBe("settings");
    if (u2.entry.kind === "settings") {
      expect(u2.entry.before.width).toBe(1280);
      expect(u2.entry.after.width).toBe(720);
    }

    const u3 = stepUndo(u2.state)!;
    expect(u3.entry.kind).toBe("recipe");
    if (u3.entry.kind === "recipe") {
      expect(u3.entry.after.excludeIds).toEqual(["m1"]);
    }
    expect(canUndo(u3.state)).toBe(false);
    expect(stepUndo(u3.state)).toBeNull();

    // Redo back forward
    const r1 = stepRedo(u3.state)!;
    expect(r1.entry.label).toBe("Exclude 1 beat");

    // Branching: pushing a new edit clears future stack
    const branched = pushStudioHistory(r1.state, {
      kind: "settings",
      label: "Mute background music",
      before: baseSettings,
      after: { ...baseSettings, music: false },
    });
    expect(canRedo(branched)).toBe(false);
    expect(peekRedo(branched)).toBeNull();
    expect(branched.past.map((e) => e.label)).toEqual(["Exclude 1 beat", "Mute background music"]);

    // Clear resets cleanly
    const cleared = clearStudioHistory();
    expect(cleared.past).toHaveLength(0);
    expect(cleared.future).toHaveLength(0);
  });

  test("enforces 100-step capacity by dropping oldest entries", () => {
    let history = createStudioHistory();
    for (let i = 1; i <= 125; i++) {
      history = pushStudioHistory(history, {
        kind: "recipe",
        label: `Step ${i}`,
        before: { ...baseRecipe, excludeIds: i > 1 ? [`m-${i - 1}`] : undefined },
        after: { ...baseRecipe, excludeIds: [`m-${i}`] },
      });
    }
    expect(history.past).toHaveLength(100);
    expect(history.past[0]!.label).toBe("Step 26");
    expect(peekUndo(history)!.label).toBe("Step 125");
  });

  test("computes uniform bulk tag patches for bulk undo/redo and returns null for heterogeneous edits", () => {
    const bulkChanges: StudioTagChange[] = [
      { momentId: "m1", before: {}, after: { "label.smart": "true" } },
      { momentId: "m2", before: { custom: "x" }, after: { custom: "x", "label.smart": "true" } },
    ];
    expect(computeUniformBulkTagPatch(bulkChanges, "undo")).toEqual({
      removeTagKeys: ["label.smart"],
    });
    expect(computeUniformBulkTagPatch(bulkChanges, "redo")).toEqual({
      addTags: { "label.smart": "true" },
    });

    const mixedChanges: StudioTagChange[] = [
      { momentId: "m1", before: { a: "1" }, after: { a: "2" } },
      { momentId: "m2", before: { b: "1" }, after: { b: "2" } },
    ];
    expect(computeUniformBulkTagPatch(mixedChanges, "undo")).toBeNull();
    expect(computeUniformBulkTagPatch([], "undo")).toBeNull();
  });

  test("structural equality helpers handle key order differences", () => {
    expect(areStudioTagsEqual({ a: "1", b: "2" }, { b: "2", a: "1" })).toBe(true);
    expect(areStudioTagsEqual({ a: "1" }, { a: "2" })).toBe(false);
    expect(areStudioRecipesEqual(baseRecipe, { ...baseRecipe })).toBe(true);
    expect(areStudioSettingsEqual(baseSettings, { ...baseSettings, range: undefined })).toBe(true);
  });
});
