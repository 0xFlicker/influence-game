import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import { parseTimingProfile } from "@influence/engine/production-moments/settings";
import { puzzlerNarratorText } from "@influence/engine/puzzler/narrator-text";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import type { RenderInput } from "@influence/engine/render-job";
import type { PuzzlerSource } from "../puzzler-api";
import { sha256 } from "./assets";
import { validateManifest } from "./manifest";
import { prepareSelectedReplay } from "./prepare-selection";

const PNG_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

function makeSilentWav(durationMs: number, sampleRate = 8000): Buffer {
  const numSamples = Math.round((durationMs / 1000) * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const originalEnv = {
  INFLUENCE_RENDER_CONFIG_PACKAGED: process.env.INFLUENCE_RENDER_CONFIG_PACKAGED,
  GIT_SHA: process.env.GIT_SHA,
  SOURCE_DIRTY: process.env.SOURCE_DIRTY,
};

let workDir = "";
let webRoot = "";

beforeEach(async () => {
  process.env.INFLUENCE_RENDER_CONFIG_PACKAGED = "1";
  process.env.GIT_SHA = "1234567890abcdef1234567890abcdef12345678";
  process.env.SOURCE_DIRTY = "0";
  workDir = await mkdtemp(join(tmpdir(), "puzzler-prepare-selection-"));
  webRoot = join(workDir, "web");
  const publicDir = join(webRoot, "public");
  await mkdir(join(publicDir, "avatars/personas"), { recursive: true });
  await mkdir(join(publicDir, "visual/influence/rooms-v1"), { recursive: true });
  await mkdir(join(publicDir, "house-highlights"), { recursive: true });
  await mkdir(join(publicDir, "music/puzzler/v1"), { recursive: true });
  await writeFile(join(publicDir, "logo.png"), PNG_PIXEL);
  await writeFile(join(publicDir, "avatars/personas/p.png"), PNG_PIXEL);
  await writeFile(join(publicDir, "visual/influence/rooms-v1/lobby.jpg"), PNG_PIXEL);
  await writeFile(join(publicDir, "house-highlights/h.png"), PNG_PIXEL);
  const musicWav = makeSilentWav(2000);
  for (const file of ["rules-intro-v1.mp3", "conversation-v1.mp3", "strategy-play-v2.mp3", "results-v1.mp3"]) {
    await writeFile(join(publicDir, "music/puzzler/v1", file), musicWav);
  }
});

afterEach(async () => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

function buildFixture(audience: "omniscient" | "public", thinking: boolean) {
  const gameId = "puzzler-batch-1";
  const sourceHash = `sha256:${"a".repeat(64)}`;
  const selectionHash = `sha256:${"b".repeat(64)}`;
  const sourceDigest = `sha256:${"c".repeat(64)}`;
  const versionDigest = `sha256:${"d".repeat(64)}`;
  const roomUrl = `/api/admin/production/games/${gameId}/source/media/arena?snapshot=snap`;
  const avatarUrl = `/api/agent-profiles/images/${"1".repeat(64)}`;
  const bodyUrl = `/api/agent-profiles/images/${"2".repeat(64)}`;

  const seats = [
    { id: "p1", name: "Aria", avatarUrl, fullBodyReferenceUrl: bodyUrl },
    { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null },
  ];

  const moments: SceneMoment[] = [
    {
      id: "event-1-1",
      ordinal: 1,
      scene: {
        kind: "rules",
        title: "Vault Gambit",
        rules: ["Bid secretly.", "Highest valid bid wins."],
        backgroundAssetId: "arena",
      },
    },
    {
      id: "event-2-1",
      ordinal: 2,
      scene: { kind: "conversation", title: "Parlor", backgroundAssetId: "arena" },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "lobby",
        participants: ["p1", "p2"],
        text: "Let us trade calmly before round one.",
        addressedPlayerId: "p2",
        replyToPlayerId: null,
      },
      ...(audience === "omniscient" && thinking
        ? { thinking: { actorId: "p1", text: "I will bluff low and take the middle vault." } }
        : {}),
    },
    {
      id: "event-3-1",
      ordinal: 3,
      scene: {
        kind: "play",
        title: "Round 1",
        action: "Bid",
        actorId: "p1",
        text: "Aria places a decisive bid of 40.",
        backgroundAssetId: "arena",
      },
      ...(audience === "omniscient" && thinking
        ? { thinking: { actorId: "p1", text: "Forty locks out Bram without busting my reserve." } }
        : {}),
    },
    {
      id: "event-4-1",
      ordinal: 4,
      scene: { kind: "results", title: "Final Standings", backgroundAssetId: "arena" },
      result: {
        orderedPlayerIds: ["p1", "p2"],
        outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2"] },
      },
    },
  ];

  const puzzlerSource: PuzzlerSource = {
    gameId,
    versionDigest,
    rendererDigest: `sha256:${"0".repeat(64)}`,
    sourceDigest,
    audience: audience === "public" ? { kind: "public" } : { kind: "combined" },
    status: "completed",
    seats,
    assets: [
      {
        id: "arena",
        role: "background",
        sha256: `sha256:${"e".repeat(64)}`,
        byteLength: PNG_PIXEL.length,
        mimeType: "image/png",
        width: 1,
        height: 1,
        provenance: { kind: "library", libraryId: "influence/rooms-v1/lobby" },
        url: roomUrl,
      },
    ],
    moments,
  };

  const catalog = assembleProductionCatalog({
    gameId,
    gameKind: "puzzler",
    audience,
    sources: moments.map((moment, idx) => ({
      kind: "puzzler-moment" as const,
      momentId: moment.id,
      eventSequence: idx + 1,
      momentKind: moment.scene.kind,
      order: { anchor: idx + 1, offset: moment.ordinal },
      ...(moment.scene.kind === "conversation"
        ? { actorId: moment.speech?.speakerId }
        : moment.scene.kind === "play"
          ? { actorId: moment.scene.actorId }
          : {}),
      ...(audience === "omniscient" && thinking && moment.thinking?.text
        ? { thinking: moment.thinking.text, defaultThinking: true }
        : {}),
    })),
  });

  const snapshot = {
    projectionVersion: 1,
    gameId,
    gameKind: "puzzler" as const,
    audience,
    thinking,
    throughEventSequence: 4,
    versionDigest,
    sourceDigest,
    publicationCutoff: "2026-12-15T00:00:00.000Z",
    sourceHash,
  };

  return { gameId, selectionHash, roomUrl, avatarUrl, bodyUrl, puzzlerSource, catalog, snapshot };
}

describe("prepareSelectedReplay for Puzzler", () => {
  test("compiles omniscient Puzzler Studio selection end-to-end with :narrator/:thinking, boardMode, music, generated & imported audio", async () => {
    const fixture = buildFixture("omniscient", true);
    const outDir = join(workDir, "bundle-omni");
    await mkdir(join(outDir, "assets"), { recursive: true });

    const generatedClipBytes = makeSilentWav(1500);
    const generatedClipSha = sha256(generatedClipBytes);
    const importedClipBytes = makeSilentWav(1200);
    const importedClipSha = sha256(importedClipBytes);
    await writeFile(join(outDir, "assets", importedClipSha), importedClipBytes);

    const seatNames = new Map(fixture.puzzlerSource.seats.map((s) => [s.id, s.name]));
    const rulesNarratorText = puzzlerNarratorText(fixture.puzzlerSource.moments[0]!, seatNames)!;
    const convSpeechText = fixture.puzzlerSource.moments[1]!.speech!.text;
    const generatedAudioUrl = `/api/admin/production/games/${fixture.gameId}/audio/ver-1?audience=omniscient&thinking=on`;

    // Note: intentionally OMIT event-3-1:thinking to verify omitted thoughts do not leak into event-3-1:narrator.
    const momentIds = [
      "event-1-1:narrator",
      "event-2-1:thinking",
      "event-2-1",
      "event-3-1:narrator",
      "event-4-1:narrator",
    ];

    const audio: PublishedAudioTrack = {
      id: "track-1",
      clips: [
        {
          momentId: "event-1-1:narrator",
          speakerId: null,
          textHash: sha256(rulesNarratorText),
          versionId: "ver-1",
          sha256: generatedClipSha,
          durationMs: 1500,
          url: generatedAudioUrl,
        },
      ],
    };

    const preparation: Extract<RenderInput, { preparation: unknown }>["preparation"] = {
      descriptor: {
        schema: "house.production-selection",
        version: 1,
        gameId: fixture.gameId,
        gameKind: "puzzler",
        audience: "omniscient",
        sourceSnapshot: fixture.snapshot,
        momentIds,
        selection: { mode: "ids", thinking: true, ids: momentIds },
        settings: {
          width: 720,
          height: 1280,
          fps: 30,
          reducedMotion: false,
          music: true,
          volume: 0.6,
          boardMode: "show",
          profile: parseTimingProfile({
            ending: { holdMs: 500 },
            overrides: {
              "event-3-1:narrator": { readingRate: 1.2 },
              // Unselected catalog moment override should be ignored cleanly (matching compilePresentation).
              "event-3-1:thinking": { thinkingRate: 1.1 },
            },
          }),
        },
        copy: { title: "Vault Cut" },
        recordings: [
          {
            momentId: "event-1-1:narrator",
            messageId: "event-1-1:narrator",
            speakerId: null,
            textHash: sha256(rulesNarratorText),
            sha256: generatedClipSha,
            durationMs: 1500,
            versionId: "ver-1",
          },
          {
            momentId: "event-2-1",
            messageId: "event-2-1",
            speakerId: "p1",
            textHash: sha256(convSpeechText),
            sha256: importedClipSha,
            durationMs: 1200,
          },
        ],
        annotations: momentIds.map((momentId) => ({ momentId, tags: {}, revision: 0 })),
        hash: fixture.selectionHash,
      },
      source: {
        snapshot: fixture.snapshot,
        status: "completed",
        title: "Vault Gambit",
        description: null,
        puzzlerSource: fixture.puzzlerSource,
        catalog: fixture.catalog,
        annotations: [],
        nextOffset: null,
      },
      audio,
      requestHash: "f".repeat(64),
    };

    const fetcher: typeof fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const pathWithQuery = `${url.pathname}${url.search}`;
        if (pathWithQuery === fixture.roomUrl || url.pathname === fixture.avatarUrl || url.pathname === fixture.bodyUrl) {
          return new Response(new Uint8Array(PNG_PIXEL), { headers: { "content-type": "image/png" } });
        }
        if (pathWithQuery === generatedAudioUrl) {
          return new Response(new Uint8Array(generatedClipBytes), { headers: { "content-type": "audio/wav" } });
        }
        return new Response("Not Found", { status: 404 });
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const manifest = await prepareSelectedReplay(
      preparation,
      outDir,
      webRoot,
      new URL("http://api.local"),
      new AbortController().signal,
      fetcher,
    );

    expect(() => validateManifest(manifest)).not.toThrow();
    expect(manifest.game).toEqual({
      id: fixture.gameId,
      slug: fixture.gameId,
      kind: "puzzler",
      audience: "omniscient",
    });
    expect(manifest.thinking).toBe(true);
    expect(manifest.cues.map((c) => c.timing.key)).toEqual(momentIds);
    expect(manifest.cues.every((c) => c.picture.kind === "puzzler" && c.picture.boardMode === "show")).toBe(true);
    // Omitted event-3-1:thinking must NOT leak into event-3-1:narrator.
    const playCue = manifest.cues[3]!;
    expect(playCue.timing.thinking).toBeNull();
    expect(playCue.picture.kind === "puzzler" && playCue.picture.moment.thinking).toBeUndefined();
    // Selected thought-only cue is preserved and followed by speechEstablished conversation cue.
    expect(manifest.cues[1]!.timing.kind).toBe("thinking");
    expect(manifest.cues[2]!.timing.speechEstablished).toBe(true);
    // Both generated and imported audio clips are scheduled alongside music.
    expect(manifest.audio.clips.filter((c) => c.purpose === "speech")).toHaveLength(2);
    expect(manifest.audio.clips.filter((c) => c.purpose === "music").length).toBeGreaterThan(0);
    // Unselected override stripped; selected override retained.
    expect(Object.keys(manifest.profile.overrides)).toEqual(["event-3-1:narrator"]);
    // manifest.json persisted to bundle directory.
    const diskManifest = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8"));
    expect(diskManifest.boundary.selectionHash).toBe(fixture.selectionHash);
  });

  test("prepares public Puzzler selection with zero private thinking and rejects tampered generated audio", async () => {
    const fixture = buildFixture("public", false);
    const outDir = join(workDir, "bundle-public");
    await mkdir(outDir, { recursive: true });
    const momentIds = ["event-1-1:narrator", "event-2-1", "event-3-1:narrator", "event-4-1:narrator"];

    const basePrep: Extract<RenderInput, { preparation: unknown }>["preparation"] = {
      descriptor: {
        schema: "house.production-selection",
        version: 1,
        gameId: fixture.gameId,
        gameKind: "puzzler",
        audience: "public",
        sourceSnapshot: fixture.snapshot,
        momentIds,
        selection: { mode: "ids", thinking: false, ids: momentIds },
        settings: {
          width: 1280,
          height: 720,
          fps: 30,
          reducedMotion: false,
          music: false,
          volume: 0.5,
          boardMode: "hide",
          profile: parseTimingProfile({ ending: { holdMs: 500 } }),
        },
        copy: {},
        recordings: [],
        annotations: momentIds.map((momentId) => ({ momentId, tags: {}, revision: 0 })),
        hash: fixture.selectionHash,
      },
      source: {
        snapshot: fixture.snapshot,
        status: "completed",
        title: "Vault Gambit",
        description: null,
        puzzlerSource: fixture.puzzlerSource,
        catalog: fixture.catalog,
        annotations: [],
        nextOffset: null,
      },
      audio: null,
      requestHash: "e".repeat(64),
    };

    const fetcher: typeof fetch = Object.assign(
      async () => new Response(new Uint8Array(PNG_PIXEL), { headers: { "content-type": "image/png" } }),
      { preconnect: globalThis.fetch.preconnect },
    );

    const manifest = await prepareSelectedReplay(
      basePrep,
      outDir,
      webRoot,
      new URL("http://api.local"),
      new AbortController().signal,
      fetcher,
    );

    expect(() => validateManifest(manifest)).not.toThrow();
    expect(manifest.game.audience).toBe("public");
    expect(manifest.thinking).toBe(false);
    expect(manifest.audio.clips).toHaveLength(0);
    expect(manifest.cues.every((c) => c.picture.kind === "puzzler" && c.picture.boardMode === "hide")).toBe(true);

    // Tampered generated audio textHash fails closed.
    const badAudioPrep: Extract<RenderInput, { preparation: unknown }>["preparation"] = {
      ...basePrep,
      descriptor: {
        ...basePrep.descriptor,
        recordings: [
          {
            momentId: "event-1-1:narrator",
            messageId: "event-1-1:narrator",
            speakerId: null,
            textHash: "0".repeat(64),
            sha256: "1".repeat(64),
            durationMs: 1500,
            versionId: "ver-bad",
          },
        ],
      },
      audio: {
        id: "track-1",
        clips: [
          {
            momentId: "event-1-1:narrator",
            speakerId: null,
            textHash: "0".repeat(64),
            versionId: "ver-bad",
            sha256: "1".repeat(64),
            durationMs: 1500,
            url: `/api/admin/production/games/${fixture.gameId}/audio/ver-bad?audience=public&thinking=off`,
          },
        ],
      },
    };
    await expect(
      prepareSelectedReplay(
        badAudioPrep,
        join(workDir, "bundle-bad"),
        webRoot,
        new URL("http://api.local"),
        new AbortController().signal,
        fetcher,
      ),
    ).rejects.toThrow("Generated audio text or speaker changed");
  });

  test("MR-001: trusts exact sha256 on Puzzler generated audio despite >50ms probe drift and still rejects corrupted or undecodable audio", async () => {
    const fixture = buildFixture("public", false);
    const momentIds = ["event-1-1:narrator", "event-2-1"];
    const speechText = "Let us trade calmly before round one.";
    const speechHash = sha256(speechText);
    const audioUrl = `/api/admin/production/games/${fixture.gameId}/audio/ver-drift?audience=public&thinking=off`;

    // Probed duration is 1500ms while canonical publication reports 1580ms (80ms > 50ms drift).
    const validWavBytes = makeSilentWav(1500);
    const validSha = sha256(validWavBytes);
    const canonicalDurationMs = 1580;

    const buildPrep = (bytesSha: string): Extract<RenderInput, { preparation: unknown }>["preparation"] => ({
      descriptor: {
        schema: "house.production-selection",
        version: 1,
        gameId: fixture.gameId,
        gameKind: "puzzler",
        audience: "public",
        sourceSnapshot: fixture.snapshot,
        momentIds,
        selection: { mode: "ids", thinking: false, ids: momentIds },
        settings: {
          width: 1280,
          height: 720,
          fps: 30,
          reducedMotion: false,
          music: false,
          volume: 0.5,
          boardMode: "show",
          profile: parseTimingProfile({ ending: { holdMs: 500 } }),
        },
        copy: {},
        recordings: [
          {
            momentId: "event-2-1",
            messageId: "event-2-1",
            speakerId: "p1",
            textHash: speechHash,
            sha256: bytesSha,
            durationMs: canonicalDurationMs,
            versionId: "ver-drift",
          },
        ],
        annotations: momentIds.map((momentId) => ({ momentId, tags: {}, revision: 0 })),
        hash: fixture.selectionHash,
      },
      source: {
        snapshot: fixture.snapshot,
        status: "completed",
        title: "Vault Gambit",
        description: null,
        puzzlerSource: fixture.puzzlerSource,
        catalog: fixture.catalog,
        annotations: [],
        nextOffset: null,
      },
      audio: {
        id: "track-drift",
        clips: [
          {
            momentId: "event-2-1",
            speakerId: "p1",
            textHash: speechHash,
            versionId: "ver-drift",
            sha256: bytesSha,
            durationMs: canonicalDurationMs,
            url: audioUrl,
          },
        ],
      },
      requestHash: "d".repeat(64),
    });

    const makeFetcher = (audioBytes: Buffer, contentType = "audio/wav"): typeof fetch =>
      Object.assign(
        async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          const pathWithQuery = `${url.pathname}${url.search}`;
          if (pathWithQuery === audioUrl) {
            return new Response(new Uint8Array(audioBytes), { headers: { "content-type": contentType } });
          }
          return new Response(new Uint8Array(PNG_PIXEL), { headers: { "content-type": "image/png" } });
        },
        { preconnect: globalThis.fetch.preconnect },
      );

    // 1. Exact SHA-256 + decodable audio succeeds despite 80ms probe drift and schedules canonical clip.durationMs.
    const driftedDir = join(workDir, "bundle-drift-ok");
    await mkdir(driftedDir, { recursive: true });
    const manifest = await prepareSelectedReplay(
      buildPrep(validSha),
      driftedDir,
      webRoot,
      new URL("http://api.local"),
      new AbortController().signal,
      makeFetcher(validWavBytes),
    );
    expect(() => validateManifest(manifest)).not.toThrow();
    const speechClips = manifest.audio.clips.filter((c) => c.purpose === "speech");
    expect(speechClips).toHaveLength(1);
    const speechCue = manifest.cues.find((c) => c.timing.key === "event-2-1");
    expect(speechCue?.timing.recording?.durationMs).toBe(canonicalDurationMs);
    expect(speechClips[0]!.endMs - speechClips[0]!.startMs).toBe(canonicalDurationMs);

    // 2. Corrupted bytes (SHA-256 mismatch) fail integrity validation.
    const corruptDir = join(workDir, "bundle-drift-corrupt");
    await mkdir(corruptDir, { recursive: true });
    await expect(
      prepareSelectedReplay(
        buildPrep(validSha),
        corruptDir,
        webRoot,
        new URL("http://api.local"),
        new AbortController().signal,
        makeFetcher(makeSilentWav(1550)),
      ),
    ).rejects.toThrow("Generated audio failed integrity validation");

    // 3. Undecodable audio bytes (matching SHA-256, non-audio / undecodable duration) fail closed.
    const undecodableBytes = Buffer.from("not-valid-audio-bytes");
    const undecodableDir = join(workDir, "bundle-drift-undecodable");
    await mkdir(undecodableDir, { recursive: true });
    await expect(
      prepareSelectedReplay(
        buildPrep(sha256(undecodableBytes)),
        undecodableDir,
        webRoot,
        new URL("http://api.local"),
        new AbortController().signal,
        makeFetcher(undecodableBytes, "audio/wav"),
      ),
    ).rejects.toThrow();
  });
});
