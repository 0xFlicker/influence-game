import { describe, expect, test } from "bun:test";
import { emptyStudioSessionSpendSummary } from "../credit-metering";
import { RENDER_JOB_STATES } from "../render-job";
import {
  applyBulkAnnotationPatch,
  BULK_ANNOTATION_MAX_MOMENTS,
  decodeAudioClipActivateRequest,
  decodeAudioClipActivateResponse,
  decodeAudioClipRetakeRequest,
  decodeAudioClipRetakeResponse,
  decodeAudioClipTakesResponse,
  decodeBatchVisualEnqueueRequest,
  decodeBatchVisualEnqueueResponse,
  decodeBulkMomentAnnotationRequest,
  decodeBulkMomentAnnotationResponse,
  decodeSparseAudioGenerateRequest,
  decodeSparseAudioGenerateResponse,
  decodeStudioMediaEnqueueRequest,
  decodeStudioMediaEnqueueResponse,
  decodeStudioMediaPlanRequest,
  decodeStudioMediaPlanResponse,
  decodeStudioTaskItem,
  decodeStudioTaskQueueResponse,
  isActiveStudioTaskStatus,
  mapRenderJobStateToStudioTaskStatus,
  STUDIO_BATCH_VISUAL_MAX_SCENES,
  STUDIO_MEDIA_PLAN_MAX_MOMENTS,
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

    const withSessionSpend = {
      ...response,
      sessionSpend: emptyStudioSessionSpendSummary("550e8400-e29b-41d4-a716-446655440000"),
    };
    expect(decodeStudioTaskQueueResponse(withSessionSpend)).toEqual(withSessionSpend);
    expect("sessionSpend" in decodeStudioTaskQueueResponse(response)).toBe(false);
    expect(() => decodeStudioTaskQueueResponse({ ...response, sessionSpend: { sessionId: "not-a-uuid" } })).toThrow();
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

describe("Phase 2 Studio task cost fields & media/retake HTTP contracts", () => {
  const sessionId = "550e8400-e29b-41d4-a716-446655440000";
  const sessionSpend = emptyStudioSessionSpendSummary(sessionId);
  const sampleQuote = {
    minMillicredits: 2_000,
    maxHoldMillicredits: 4_000,
    estimatedProviderCostMicrousd: 10_000,
    unpriced: false,
    pricingSource: "google:gemini-nano-banana-3",
    itemCount: 1,
  };

  test("supports optional backward-compatible cost fields and momentId on StudioTaskItem", () => {
    const enriched = makeTask({
      kind: "audio_clip_retake",
      target: { momentId: "pm1:m-1", clipId: "clip-1" },
      costMicrousd: 10_000,
      billedMillicredits: 2_000,
      unpriced: false,
    });
    expect(decodeStudioTaskItem(enriched)).toEqual(enriched);

    const legacy = makeTask();
    expect(decodeStudioTaskItem(legacy)).toEqual(legacy);
    expect("costMicrousd" in decodeStudioTaskItem(legacy)).toBe(false);

    for (const bad of [
      { ...enriched, costMicrousd: -1 },
      { ...enriched, billedMillicredits: 1.5 },
      { ...enriched, unpriced: "yes" },
    ]) {
      expect(() => decodeStudioTaskItem(bad)).toThrow();
    }
  });

  test("validates Media Planner & Enqueue requests and responses", () => {
    const planReq = decodeStudioMediaPlanRequest({
      momentIds: ["pm1:a", "pm1:b", "pm1:a"],
      audience: "public",
      thinking: true,
      visuals: true,
      audio: true,
      imageModel: "google:gemini-nano-banana-3",
      geminiDeliveryMode: "standard",
      autoPublishVerified: true,
    });
    expect(planReq.momentIds).toEqual(["pm1:a", "pm1:b"]);

    for (const bad of [
      { momentIds: [], audience: "public", thinking: false, visuals: true, audio: false },
      {
        momentIds: Array.from({ length: STUDIO_MEDIA_PLAN_MAX_MOMENTS + 1 }, (_, i) => `pm1:${i}`),
        audience: "public", thinking: false, visuals: true, audio: false,
      },
      { momentIds: ["pm1:a"], audience: "mystery", thinking: true, visuals: true, audio: false },
      { momentIds: ["pm1:a"], audience: "public", thinking: false, visuals: true, audio: false, imageModel: "bad:model" },
      { momentIds: ["pm1:a"], audience: "public", thinking: false, visuals: true, audio: false, geminiDeliveryMode: "flex" },
      { momentIds: ["pm1:a"], audience: "public", thinking: false, visuals: true, audio: false, extra: 1 },
    ]) {
      expect(() => decodeStudioMediaPlanRequest(bad)).toThrow();
    }

    const planRes = {
      planHash: `sha256:${"b".repeat(64)}`,
      momentCount: 2,
      visuals: {
        requested: true,
        missingScenes: [{
          key: "r1-mingle-0",
          previewHash: `sha256:${"c".repeat(64)}`,
          sceneId: null,
          roomId: "room-1",
          roomName: "Mingle Lounge",
          round: 1,
          status: "missing" as const,
          momentIds: ["pm1:a", "pm1:b"],
          quote: sampleQuote,
        }],
        staleScenes: [],
        activeScenes: [],
        readyScenes: [],
        nonSceneMomentCount: 0,
        quote: sampleQuote,
      },
      audio: {
        requested: true,
        unvoicedMomentIds: ["pm1:a"],
        voicedMomentIds: ["pm1:b"],
        nonSpeakableMomentIds: [],
        activeTrackId: "track-1",
        activeTrackStatus: "ready",
        hasGeminiClips: true,
        quote: sampleQuote,
      },
      totalQuote: { ...sampleQuote, minMillicredits: 4_000, maxHoldMillicredits: 8_000, estimatedProviderCostMicrousd: 20_000, itemCount: 2 },
    };
    expect(decodeStudioMediaPlanResponse(planRes)).toEqual(planRes);
    expect(() => decodeStudioMediaPlanResponse({ ...planRes, momentCount: 501 })).toThrow();

    const enqueueReq = decodeStudioMediaEnqueueRequest({
      planHash: planRes.planHash,
      requestId: "req-1",
      momentIds: ["pm1:a", "pm1:a"],
      audience: "public",
      thinking: false,
      visuals: true,
      audio: false,
      includeStaleVisuals: true,
    });
    expect(enqueueReq.momentIds).toEqual(["pm1:a"]);
    expect(() => decodeStudioMediaEnqueueRequest({
      planHash: planRes.planHash,
      requestId: "req-1",
      momentIds: ["pm1:a"],
      audience: "public",
      thinking: false,
      visuals: false,
      audio: false,
    })).toThrow();
    expect(() => decodeStudioMediaEnqueueRequest({
      planHash: planRes.planHash,
      requestId: "   ",
      momentIds: ["pm1:a"],
      audience: "public",
      thinking: false,
      visuals: true,
      audio: false,
    })).toThrow();

    const enqueueRes = {
      queuedVisualJobs: [{ sceneKey: "r1-mingle-0", sceneId: null, jobId: "job-1", status: "queued" }],
      skippedVisualScenes: [{ sceneKey: "r1-mingle-1", reason: "already_ready" }],
      audioTrackId: "track-1",
      audioCoverage: "partial" as const,
      audioQueuedClipCount: 1,
      sessionSpend,
    };
    expect(decodeStudioMediaEnqueueResponse(enqueueRes)).toEqual(enqueueRes);
    const partialEnqueueRes = {
      ...enqueueRes,
      audioCoverage: null,
      audioQueuedClipCount: 0,
      audioError: {
        code: "insufficient_credits" as const,
        message: "Insufficient credits: 0 mCr available, 2500 mCr required",
        availableMillicredits: 0,
        requiredMillicredits: 2500,
      },
    };
    expect(decodeStudioMediaEnqueueResponse(partialEnqueueRes)).toEqual(partialEnqueueRes);
    expect(() => decodeStudioMediaEnqueueResponse({ ...enqueueRes, audioCoverage: "half" })).toThrow();
    expect(() =>
      decodeStudioMediaEnqueueResponse({
        ...enqueueRes,
        audioError: { code: "unknown_code", message: "bad" },
      }),
    ).toThrow();
  });

  test("validates Batch Visuals and Sparse Audio Generate requests and responses", () => {
    const batchReq = decodeBatchVisualEnqueueRequest({
      requestId: "batch-1",
      scenes: [{ key: "r1-s1", previewHash: "sha256:abc", sceneId: null }],
      imageModel: "openai:gpt-image-2.6",
      autoPublishVerified: false,
    });
    expect(batchReq.scenes).toHaveLength(1);

    for (const bad of [
      { requestId: "batch-1", scenes: [] },
      { requestId: "batch-1", scenes: [{ key: "r1-s1", previewHash: "h1" }, { key: "r1-s1", previewHash: "h2" }] },
      {
        requestId: "batch-1",
        scenes: Array.from({ length: STUDIO_BATCH_VISUAL_MAX_SCENES + 1 }, (_, i) => ({ key: `s${i}`, previewHash: "h" })),
      },
    ]) {
      expect(() => decodeBatchVisualEnqueueRequest(bad)).toThrow();
    }

    const batchRes = {
      queued: [{ sceneKey: "r1-s1", sceneId: "scene-1", jobId: "job-1", version: 2 }],
      skipped: [{ sceneKey: "r1-s2", code: "stale_preview", message: "Preview hash changed" }],
      sessionSpend,
    };
    expect(decodeBatchVisualEnqueueResponse(batchRes)).toEqual(batchRes);
    expect(() => decodeBatchVisualEnqueueResponse({ ...batchRes, queued: [{ sceneKey: "r1-s1", sceneId: null, jobId: "j", version: -1 }] })).toThrow();

    const sparsePartial = decodeSparseAudioGenerateRequest({
      requestId: "audio-1",
      coverage: "partial",
      momentIds: ["pm1:a", "pm1:b", "pm1:a"],
      geminiDeliveryMode: "batch",
    });
    expect(sparsePartial.momentIds).toEqual(["pm1:a", "pm1:b"]);
    expect(decodeSparseAudioGenerateRequest({ requestId: "audio-2", coverage: "full" })).toEqual({
      requestId: "audio-2",
      coverage: "full",
    });
    expect(() => decodeSparseAudioGenerateRequest({ requestId: "audio-3", coverage: "partial" })).toThrow();
    expect(() => decodeSparseAudioGenerateRequest({ requestId: "audio-3", coverage: "partial", momentIds: [] })).toThrow();

    const sparseRes = {
      trackId: "track-9",
      coverage: "partial" as const,
      queuedClipCount: 2,
      totalClipCount: 10,
      reusedClipCount: 8,
      sessionSpend,
    };
    expect(decodeSparseAudioGenerateResponse(sparseRes)).toEqual(sparseRes);
  });

  test("validates Audio Clip Takes, Retake, and Activate requests and responses", () => {
    const takesRes = {
      momentId: "pm1:a",
      clipId: "clip-1",
      acceptedText: "I trust Ada. Do you?",
      speakerName: "Sera",
      defaultVoiceId: "google-kore",
      defaultProvider: "gemini" as const,
      activeVersionId: "ver-2",
      activeRetakeJob: { id: "retake-1", status: "running", createdAt: "2026-12-13T12:00:00.000Z" },
      takes: [
        {
          versionId: "ver-1",
          clipId: "clip-1",
          momentId: "pm1:a",
          sourceHash: "sha256:111",
          active: false,
          isOriginal: true,
          createdAt: "2026-12-13T11:00:00.000Z",
          durationMs: 2415.5,
          contentType: "audio/mpeg",
          audioUrl: "/api/games/g1/audio/ver-1.mp3",
          direction: null,
          costMicrousd: 1_200,
          billedMillicredits: 240,
          unpriced: false,
        },
        {
          versionId: "ver-2",
          clipId: "clip-1",
          momentId: "pm1:a",
          sourceHash: "sha256:111",
          active: true,
          isOriginal: false,
          createdAt: "2026-12-13T11:30:00.000Z",
          durationMs: 2680,
          contentType: "audio/mpeg",
          audioUrl: "/api/games/g1/audio/ver-2.mp3",
          direction: {
            style: "heated, confrontational",
            vocalCuesApplied: true,
            vocalCuesText: "I trust Ada. <short pause> Do you?",
            voiceId: "google-kore",
            provider: "gemini",
            serviceTier: "standard",
          },
          costMicrousd: null,
          billedMillicredits: null,
          unpriced: true,
        },
      ],
    };
    expect(decodeAudioClipTakesResponse(takesRes)).toEqual(takesRes);
    expect(() => decodeAudioClipTakesResponse({ ...takesRes, defaultProvider: "openai" })).toThrow();

    const retakeReq = decodeAudioClipRetakeRequest({
      requestId: "retake-req-1",
      momentIds: ["pm1:a", "pm1:a"],
      audience: "mystery",
      direction: {
        style: "dry, deadpan",
        vocalCuesText: "I trust Ada. <short pause> Do you?",
      },
      provider: "gemini",
      serviceTier: "standard",
      voiceId: "google-kore",
      autoActivate: true,
    });
    expect(retakeReq.momentIds).toEqual(["pm1:a"]);
    expect(retakeReq.audience).toBe("mystery");

    // Rejects mismatched provider/voice, conflicting voiceIds, invalid direction tags, oversized style, invalid audience
    for (const bad of [
      { requestId: "r1", momentIds: [] },
      { requestId: "r1", momentIds: ["pm1:a"], audience: "combined" },
      { requestId: "r1", momentIds: ["pm1:a"], provider: "gemini", voiceId: "ara" },
      { requestId: "r1", momentIds: ["pm1:a"], provider: "xai", voiceId: "google-kore" },
      { requestId: "r1", momentIds: ["pm1:a"], voiceId: "google-kore", direction: { voiceId: "google-puck" } },
      { requestId: "r1", momentIds: ["pm1:a"], direction: { style: "x".repeat(281) } },
      { requestId: "r1", momentIds: ["pm1:a"], direction: { vocalCuesText: "Hi <gasp>" } },
      { requestId: "r1", momentIds: ["pm1:a"], serviceTier: "batch" },
    ]) {
      expect(() => decodeAudioClipRetakeRequest(bad)).toThrow();
    }

    const retakeRes = {
      jobId: "retake-job-1",
      status: "queued" as const,
      momentIds: ["pm1:a"],
      quote: sampleQuote,
      sessionSpend,
    };
    expect(decodeAudioClipRetakeResponse(retakeRes)).toEqual(retakeRes);
    expect(() => decodeAudioClipRetakeResponse({ ...retakeRes, status: "cancelled" })).toThrow();

    expect(decodeAudioClipActivateRequest({ versionId: "ver-2" })).toEqual({ versionId: "ver-2" });
    expect(decodeAudioClipActivateRequest({ versionId: "ver-2", audience: "mystery" })).toEqual({
      versionId: "ver-2",
      audience: "mystery",
    });
    expect(() => decodeAudioClipActivateRequest({ versionId: "  " })).toThrow();
    expect(() => decodeAudioClipActivateRequest({ versionId: "ver-2", audience: "invalid" })).toThrow();
    expect(() => decodeAudioClipActivateRequest({ versionId: "ver-2", extra: true })).toThrow();

    const activateRes = {
      momentId: "pm1:a",
      clipId: "clip-1",
      activeVersionId: "ver-2",
      publicationVersion: "pub-2",
      audioUrl: "/api/games/g1/audio/ver-2.mp3",
      durationMs: 2680,
      sessionSpend,
    };
    expect(decodeAudioClipActivateResponse(activateRes)).toEqual(activateRes);
    expect(() => decodeAudioClipActivateResponse({ ...activateRes, durationMs: -1 })).toThrow();
  });
});
