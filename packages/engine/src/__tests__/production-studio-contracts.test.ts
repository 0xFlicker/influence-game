import { describe, expect, test } from "bun:test";
import { RENDER_JOB_STATES } from "../render-job";
import {
  applyBulkAnnotationPatch,
  BULK_ANNOTATION_MAX_MOMENTS,
  decodeBulkMomentAnnotationRequest,
  decodeBulkMomentAnnotationResponse,
  decodeStudioTaskItem,
  decodeStudioTaskQueueResponse,
  isActiveStudioTaskStatus,
  mapRenderJobStateToStudioTaskStatus,
  STUDIO_TASK_KINDS,
  STUDIO_TASK_STATUSES,
  summarizeStudioTasks,
  type StudioTaskItem,
} from "../production-studio-contracts";

function makeTask(patch: Partial<StudioTaskItem> = {}): StudioTaskItem {
  return {
    id: "render:job-1",
    kind: "render_export",
    gameId: "game-1",
    gameSlug: "game-one",
    gameTitle: "The Last Promise",
    status: "preparing",
    target: { workload: "studio-export", audience: "public", jobId: "job-1", label: "1080p Cut" },
    progress: { completed: 0, total: 100, pct: 0, step: "Preparing source assets" },
    costUsd: 0.12,
    budgetUsd: 1.5,
    failure: null,
    retryable: false,
    cancellable: true,
    createdAt: "2026-10-10T12:00:00.000Z",
    updatedAt: "2026-10-10T12:00:05.000Z",
    ...patch,
  };
}

describe("Studio task queue contracts", () => {
  test("maps every RenderJobState cleanly and summarizes task queues accurately", () => {
    for (const state of RENDER_JOB_STATES) {
      const mapped = mapRenderJobStateToStudioTaskStatus(state);
      expect((STUDIO_TASK_STATUSES as readonly string[]).includes(mapped)).toBe(true);
    }
    expect(mapRenderJobStateToStudioTaskStatus("preparing")).toBe("preparing");
    expect(isActiveStudioTaskStatus("preparing")).toBe(true);
    expect(isActiveStudioTaskStatus("waiting_external")).toBe(true);
    expect(isActiveStudioTaskStatus("needs_reconciliation")).toBe(false);

    const tasks = [
      makeTask({ id: "t1", status: "preparing" }),
      makeTask({ id: "t2", kind: "audio_track", status: "waiting_external", target: { trackId: "tr-1" } }),
      makeTask({ id: "t3", kind: "visual_scene", status: "needs_reconciliation", target: { sceneKey: "r3-mingle-1" } }),
      makeTask({ id: "t4", kind: "audio_clip_retake", status: "failed", failure: "Provider timeout", retryable: true, cancellable: false }),
      makeTask({ id: "t5", kind: "house_cut", status: "succeeded", progress: { completed: 1, total: 1, pct: 100, step: null } }),
      makeTask({ id: "t6", kind: "episode_name", status: "cancelled" }),
    ];
    expect(summarizeStudioTasks(tasks)).toEqual({ active: 2, failed: 1, needsReconciliation: 1, succeeded: 1 });
  });

  test("decodes valid task queue responses and rejects malformed payloads", () => {
    const response = {
      tasks: STUDIO_TASK_KINDS.map((kind, i) => makeTask({ id: `task-${i}`, kind })),
      summary: { active: STUDIO_TASK_KINDS.length, failed: 0, needsReconciliation: 0, succeeded: 0 },
      stalePins: {
        visualsBehind: true,
        audioBehind: false,
        latestVisualPublishedAt: "2026-10-10T12:05:00.000Z",
      },
      nextCursor: null,
    };
    expect(decodeStudioTaskQueueResponse(response)).toEqual(response);

    for (const bad of [
      { ...makeTask(), kind: "unknown_kind" },
      { ...makeTask(), status: "bogus" },
      { ...makeTask(), progress: { completed: -1, total: 10, pct: 0, step: null } },
      { ...makeTask(), progress: { completed: 1, total: 10, pct: 101, step: null } },
      { ...makeTask(), costUsd: -0.01 },
      { ...makeTask(), createdAt: "not-a-date" },
      { ...makeTask(), extraField: true },
      { ...makeTask(), target: { audience: "secret" } },
    ]) {
      expect(() => decodeStudioTaskItem(bad)).toThrow();
    }

    expect(() => decodeStudioTaskQueueResponse({ ...response, stalePins: { visualsBehind: "yes", audioBehind: false } })).toThrow();
    expect(() => decodeStudioTaskQueueResponse({ ...response, extra: 1 })).toThrow();
  });
});

describe("Bulk moment annotation contracts", () => {
  test("decodes valid bulk requests/responses and applies tag patches deterministically", () => {
    const req = decodeBulkMomentAnnotationRequest({
      snapshot: { sourceHash: `sha256:${"a".repeat(64)}` },
      audience: "public",
      thinking: true,
      momentIds: ["pm1:a", "pm1:b"],
      addTags: { "label.smart": "true", cut: "youtube" },
      removeTagKeys: ["label.mistake"],
      expectedRevisions: { "pm1:a": 2, "pm1:b": 0 },
    });
    expect(req.momentIds).toEqual(["pm1:a", "pm1:b"]);
    expect(req.expectedRevisions).toEqual({ "pm1:a": 2, "pm1:b": 0 });

    const patched = applyBulkAnnotationPatch({ "label.mistake": "true", keep: "yes" }, req);
    expect(patched).toEqual({ keep: "yes", "label.smart": "true", cut: "youtube" });

    const res = decodeBulkMomentAnnotationResponse({
      annotations: [{ momentId: "pm1:a", tags: { "label.smart": "true" }, revision: 3 }],
      updatedCount: 1,
      conflicts: [{ momentId: "pm1:b", tags: { "label.aggressive": "true" }, revision: 1 }],
    });
    expect(res.updatedCount).toBe(1);
    expect(res.conflicts).toHaveLength(1);
  });

  test("rejects invalid bulk requests, Mystery thinking, overlapping keys, and overflow", () => {
    const base = {
      snapshot: { sourceHash: `sha256:${"a".repeat(64)}` },
      audience: "public",
      thinking: false,
      momentIds: ["pm1:a"],
      addTags: { "label.smart": "true" },
    };
    for (const bad of [
      { ...base, audience: "mystery", thinking: true },
      { ...base, momentIds: [] },
      { ...base, momentIds: ["pm1:a", "pm1:a"] },
      { ...base, momentIds: Array.from({ length: BULK_ANNOTATION_MAX_MOMENTS + 1 }, (_, i) => `pm1:${i}`) },
      { ...base, addTags: undefined, removeTagKeys: undefined },
      { ...base, addTags: {} },
      { ...base, removeTagKeys: ["label.smart"] }, // overlaps with addTags
      { ...base, addTags: undefined, removeTagKeys: ["__proto__"] },
      { ...base, addTags: undefined, removeTagKeys: ["bad key"] },
      { ...base, expectedRevisions: { "pm1:not-in-batch": 0 } },
      { ...base, expectedRevisions: { "pm1:a": -1 } },
      { ...base, extra: true },
    ]) {
      expect(() => decodeBulkMomentAnnotationRequest(bad)).toThrow();
    }

    const thirtyTwo = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, "v"]));
    expect(() => applyBulkAnnotationPatch(thirtyTwo, { addTags: { overflow: "1" } })).toThrow("32");
  });
});
