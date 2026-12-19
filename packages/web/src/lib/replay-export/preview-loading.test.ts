import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { PublishedAudioClip, PublishedAudioTrack } from "@influence/engine/audio-track";
import {
  buildPreviewAudioMetadata,
  findNearestPreviewClipIndex,
  prefetchPreviewAudioWindow,
  preparePreviewMediaWindow,
  type PreviewMediaCache,
} from "../production-studio";
import { INFLUENCE_MUSIC } from "../../app/games/[slug]/components/influence-music";
import type { ExportCue } from "./cues";
import { attachGeneratedAudio } from "./generated-audio";
import { compilePresentation, type PresentationMoment } from "./presentation";
import { parseTimingProfile } from "./timing";

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function makeSpokenMoments(count: number, withPrivateScenes = false): PresentationMoment[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `moment-${index}`;
    const cue: ExportCue = {
      momentId: id,
      label: `Round 1 · Lobby · ${index}`,
      source: { kind: "influence", eventSequence: index + 1, transcriptId: index + 1 },
      speech: { messageId: String(index + 1), speakerId: "p1", speaker: "Ada", text: `Line ${index} spoken in the room.` },
      music: { key: "g:1:social", ...INFLUENCE_MUSIC.social, repeat: true, continueAtEnd: false },
      timing: {
        key: id,
        kind: "speech",
        baseDurationMs: 3200,
        speech: { showAtMs: 200, readAtMs: 500, hideAtMs: 2600, hiddenAtMs: 2900 },
        thinking: null,
      },
      picture: {
        kind: "influence",
        cue: {
          source: "classic",
          kind: "classic_transcript",
          key: id,
          canonicalSequence: index + 1,
          round: 1,
          phase: "LOBBY",
          stage: "done",
          baseDurationMs: 3200,
          sceneIndex: 0,
          messageIndex: index,
          speechPresentation: "solo",
        },
        beat: {
          kind: "portrait",
          purpose: "Conversation",
          player: {
            id: "p1",
            name: "Ada",
            persona: "",
            avatarUrl: withPrivateScenes ? `/api/admin/production/games/g/media/${index}` : `/avatars/personas/strategic.png`,
          },
          speech: { id, playerId: "p1", speaker: "Ada", text: `Line ${index} spoken in the room.` },
        },
        rooms: [],
        roster: [{ id: "p1", name: "Ada", persona: "" }],
        ledger: null,
      },
    };
    return { id, segments: [cue] };
  });
}

test("attachGeneratedAudio binds clips with bounded concurrency while preserving order and strict SHA-256 checks", async () => {
  const moments = makeSpokenMoments(20);
  const publication: PublishedAudioTrack = {
    id: "track-concurrent",
    clips: moments.map((moment, index) => ({
      momentId: moment.id,
      speakerId: "p1",
      textHash: sha256(moment.segments[0]!.speech!.text),
      versionId: `v-${index}`,
      sha256: sha256(`bytes-${index}`),
      durationMs: 1500 + index * 25,
      url: `/api/admin/production/games/g/audio/${index}`,
    })),
  };
  let active = 0;
  let peak = 0;
  const attached = await attachGeneratedAudio({
    source: moments,
    selectedIds: moments.map((m) => m.id),
    publication,
    concurrency: 6,
    hash: sha256,
    asset: async (clip) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { path: clip.url, sha256: clip.sha256, mediaType: "audio", durationMs: clip.durationMs };
    },
  });
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(6);
  expect(attached.recordings.map((r) => r.momentId)).toEqual(moments.map((m) => m.id));
  expect(attached.source.map((m) => m.segments[0]!.timing.recording?.durationMs)).toEqual(
    publication.clips.map((c) => c.durationMs),
  );

  // Tampered SHA-256 still fails closed.
  await expect(
    attachGeneratedAudio({
      source: moments.slice(0, 3),
      selectedIds: moments.slice(0, 3).map((m) => m.id),
      publication,
      hash: sha256,
      asset: async (clip) => ({ path: clip.url, sha256: "tampered", mediaType: "audio", durationMs: clip.durationMs }),
    }),
  ).rejects.toThrow("integrity");
});

test("buildPreviewAudioMetadata compiles full timeline and music synchronously without downloading MP3s", () => {
  const moments = makeSpokenMoments(25);
  const track: PublishedAudioTrack = {
    id: "preview-track",
    clips: moments.map((moment, index) => ({
      momentId: moment.id,
      speakerId: "p1",
      textHash: sha256(moment.segments[0]!.speech!.text),
      versionId: `v-${index}`,
      sha256: sha256(`audio-${index}`),
      durationMs: 2000 + index * 10,
      url: `/api/admin/production/games/g/audio/${index}`,
    })),
  };

  const preview = buildPreviewAudioMetadata(moments, track);
  expect(preview.clips).toHaveLength(25);
  expect(preview.recordings).toHaveLength(25);
  expect(preview.clipIndexByMomentId["moment-12"]).toBe(12);
  expect(preview.metadata[track.clips[0]!.url]).toEqual({
    path: track.clips[0]!.url,
    url: track.clips[0]!.url,
    sha256: track.clips[0]!.sha256,
    durationMs: 2000,
    mediaType: "audio",
  });
  expect(preview.assets[INFLUENCE_MUSIC.social.src]?.durationMs).toBeGreaterThan(0);

  // Compiles immediately with music=true using zero downloaded blobs.
  const compiled = compilePresentation({
    source: preview.source,
    selectedIds: moments.map((m) => m.id),
    profile: parseTimingProfile({ ending: { holdMs: 0 } }),
    fps: 30,
    assets: preview.assets,
    music: true,
    volume: 0.3,
  });
  expect(compiled.cues).toHaveLength(25);
  expect(compiled.audio.clips.filter((c) => c.purpose === "speech")).toHaveLength(25);
  expect(compiled.audio.clips.some((c) => c.purpose === "music")).toBe(true);
  expect(findNearestPreviewClipIndex(compiled.cues, 12, preview.clipIndexByMomentId)).toBe(12);
});

test("preparePreviewMediaWindow loads only the sliding window around playhead with closest-first priority and bounded concurrency", async () => {
  const moments = makeSpokenMoments(40, true);
  const cues = moments.map((m) => m.segments[0]!);
  const cache: PreviewMediaCache = { assets: new Map(), urls: new Map() };
  const fetched: string[] = [];
  let active = 0;
  let peak = 0;
  const progressEvents: Array<{ loaded: number; total: number }> = [];

  try {
    const first = await preparePreviewMediaWindow(cues, 20, {
      signal: new AbortController().signal,
      cache,
      radius: 4,
      concurrency: 3,
      includeMusic: false,
      privateMedia: {
        urls: cache.urls,
        read: async (url) => {
          fetched.push(url);
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 8));
          active -= 1;
          return new Blob([new TextEncoder().encode(url)], { type: "image/png" });
        },
      },
      probe: async () => ({ width: 512, height: 512 }),
      onProgress: (p) => progressEvents.push({ loaded: p.loaded, total: p.total }),
    });

    expect(first.windowStart).toBe(16);
    expect(first.windowEnd).toBe(24);
    expect(first.total).toBe(9);
    expect(first.loaded).toBe(9);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    // Active cue 20 is requested first before distant neighbors.
    expect(fetched[0]).toBe("/api/admin/production/games/g/media/20");
    expect(Object.keys(first.urls)).toHaveLength(9);
    expect(progressEvents.at(-1)).toEqual({ loaded: 9, total: 9 });

    // Shifting window by +2 only fetches the 2 newly uncovered cues (25 and 26).
    fetched.length = 0;
    const shifted = await preparePreviewMediaWindow(cues, 22, {
      signal: new AbortController().signal,
      cache,
      radius: 4,
      concurrency: 3,
      includeMusic: false,
      privateMedia: {
        urls: cache.urls,
        read: async (url) => {
          fetched.push(url);
          return new Blob([new TextEncoder().encode(url)], { type: "image/png" });
        },
      },
      probe: async () => ({ width: 512, height: 512 }),
    });
    expect(shifted.windowStart).toBe(18);
    expect(shifted.windowEnd).toBe(26);
    expect(fetched.sort()).toEqual([
      "/api/admin/production/games/g/media/25",
      "/api/admin/production/games/g/media/26",
    ]);
  } finally {
    cache.urls.forEach((url) => URL.revokeObjectURL(url));
  }
});

test("prefetchPreviewAudioWindow downloads and verifies sliding-window clips into ObjectURLs with bounded concurrency", async () => {
  const payloads = Array.from({ length: 30 }, (_, index) => new TextEncoder().encode(`mp3-clip-${index}`));
  const clips: PublishedAudioClip[] = payloads.map((bytes, index) => ({
    momentId: `m-${index}`,
    speakerId: "p1",
    textHash: sha256(`line-${index}`),
    versionId: `ver-${index}`,
    sha256: sha256(bytes),
    durationMs: 1200 + index * 10,
    url: `/api/admin/production/games/g/audio/${index}`,
  }));
  const cache: PreviewMediaCache = { assets: new Map(), urls: new Map() };
  const requested: string[] = [];
  const readyClips: string[] = [];
  let active = 0;
  let peak = 0;

  try {
    const result = await prefetchPreviewAudioWindow(clips, 10, {
      signal: new AbortController().signal,
      cache,
      radius: 3,
      concurrency: 4,
      read: async (url) => {
        requested.push(url);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 8));
        active -= 1;
        const idx = Number(url.split("/").at(-1));
        return new Blob([payloads[idx]!], { type: "audio/mpeg" });
      },
      onClipReady: (clip) => readyClips.push(clip.momentId),
    });

    expect(result.windowStart).toBe(7);
    expect(result.windowEnd).toBe(13);
    expect(result.loaded).toBe(7);
    expect(result.total).toBe(7);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(requested[0]).toBe("/api/admin/production/games/g/audio/10");
    expect(readyClips).toHaveLength(7);
    for (let i = 7; i <= 13; i++) {
      const clipUrl = clips[i]!.url;
      expect(result.urls[clipUrl]).toStartWith("blob:");
      expect(result.assets[clipUrl]?.path).toBe(result.urls[clipUrl]);
    }

    // Re-running on the same window does zero redundant fetches.
    requested.length = 0;
    const cachedPass = await prefetchPreviewAudioWindow(clips, 10, {
      signal: new AbortController().signal,
      cache,
      radius: 3,
      read: async () => {
        requested.push("unexpected");
        return new Blob([]);
      },
    });
    expect(requested).toEqual([]);
    expect(cachedPass.loaded).toBe(7);

    // Integrity mismatch fails closed without polluting cache.
    const tamperedCache: PreviewMediaCache = { assets: new Map(), urls: new Map() };
    await expect(
      prefetchPreviewAudioWindow([clips[0]!], 0, {
        signal: new AbortController().signal,
        cache: tamperedCache,
        read: async () => new Blob([new TextEncoder().encode("corrupted")]),
      }),
    ).rejects.toThrow("integrity");
    expect(tamperedCache.urls.size).toBe(0);
    expect(tamperedCache.assets.size).toBe(0);
  } finally {
    cache.urls.forEach((url) => URL.revokeObjectURL(url));
  }
});
