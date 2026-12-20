import { test, expect } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundlePath,
  fetchReplay,
  hasValidAudioContainerHeader,
  inspectAudioContainer,
  parseStaticImageDimensions,
  ReplayAssets,
  runWithConcurrency,
  sha256,
  snapshotStageArt,
} from "./assets";
import { attachGeneratedAudio } from "./generated-audio";
import { workerMediaFetch } from "./worker-media-fetch";
import {influenceOpening} from "../../app/games/[slug]/components/influence-opening";
test("bundle paths cannot escape into arbitrary local files", () => {
  for (const path of ["../secret", "/etc/passwd", "."])
    expect(() => bundlePath("/tmp/bundle", path)).toThrow();
  expect(bundlePath("/tmp/bundle", "assets/abc")).toBe(
    "/tmp/bundle/assets/abc",
  );
});

test("Influence opening freezes every media reference instead of reading the live public tree", async () => {
  const visited: string[] = [];
  class RecordingAssets extends ReplayAssets {
    override async cache(source: string) {
      visited.push(source);
      return `assets/frozen-${visited.length}`;
    }
  }
  const assets = new RecordingAssets("/tmp/unused-bundle", "/tmp/unused-public", new URL("http://localhost"), new AbortController().signal);
  const cue = influenceOpening("g",[{id:"a",name:"A",avatarUrl:"/avatar.png"}])[2]!;
  const picture = await assets.freeze({kind:"influence-opening",cue,fullBodyUrl:"/body.png",portraitUrl:"/portrait.png",fallbackPortraitUrl:"/fallback.png"});
  expect(visited).toEqual(expect.arrayContaining([
    cue.opening.backgroundUrl, cue.opening.entranceVideoUrl, cue.opening.posterUrl,
    cue.opening.logoUrl, cue.opening.musicUrl, "/avatar.png", "/body.png", "/portrait.png", "/fallback.png",
  ]));
  expect(visited).toHaveLength(9);
  expect(picture.cue.opening.entranceVideoUrl).toStartWith("assets/");
  expect(picture.cue.opening.musicUrl).toStartWith("assets/");
  expect(picture.fullBodyUrl).toStartWith("assets/");
});
test("API credentials do not follow an asset redirect to another origin", async () => {
  let received: string | null = null,
    authorized = false;
  const target = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      received = request.headers.get("authorization");
      return new Response("image");
    },
  });
  const source = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      authorized = request.headers.get("authorization") === "Bearer test-only";
      return Response.redirect(target.url, 302);
    },
  });
  try {
    await fetchReplay(
      source.url,
      source.url,
      "test-only",
      AbortSignal.timeout(5000),
    );
    expect(authorized).toBe(true);
    expect(received).toBeNull();
  } finally {
    source.stop(true);
    target.stop(true);
  }
});

test("fetchReplay sends POST JSON bodies to the API origin and refuses redirects on POST", async () => {
  const received: Array<{ method: string; contentType: string | null; authorization: string | null; body: unknown }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (new URL(request.url).pathname === "/redirect") return Response.redirect(new URL("/source", request.url), 302);
      received.push({
        method: request.method,
        contentType: request.headers.get("content-type"),
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      });
      return Response.json({ ok: true });
    },
  });
  try {
    const response = await fetchReplay(
      new URL("/source", server.url),
      server.url,
      "post-token",
      AbortSignal.timeout(5000),
      fetch,
      { method: "POST", body: { audience: "public", thinking: true, limit: 256 } },
    );
    expect(await response.json()).toEqual({ ok: true });
    expect(received).toEqual([{
      method: "POST",
      contentType: "application/json",
      authorization: "Bearer post-token",
      body: { audience: "public", thinking: true, limit: 256 },
    }]);
    await expect(fetchReplay(
      new URL("/redirect", server.url),
      server.url,
      "post-token",
      AbortSignal.timeout(5000),
      fetch,
      { method: "POST", body: { audience: "public", thinking: true } },
    )).rejects.toThrow("Replay POST redirected");
  } finally {
    server.stop(true);
  }
});

test("parseStaticImageDimensions reads complete PNG, JPEG, and WebP containers and rejects truncated or animated payloads", async () => {
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
  );
  expect(parseStaticImageDimensions(png1x1)).toEqual({ width: 1, height: 1 });
  // Truncated 24-byte PNG (incomplete IHDR, no IDAT/IEND) must return null and fall back to ffprobe.
  expect(parseStaticImageDimensions(png1x1.subarray(0, 24))).toBeNull();
  // PNG missing IEND must return null.
  expect(parseStaticImageDimensions(png1x1.subarray(0, png1x1.length - 12))).toBeNull();

  // Synthetic APNG carrying acTL before IDAT must return null (falls back to ffprobe).
  const apng = Buffer.concat([
    png1x1.subarray(0, 33),
    Buffer.from([0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]),
    png1x1.subarray(33),
  ]);
  expect(parseStaticImageDimensions(apng)).toBeNull();

  // Complete JPEG with SOF0 (width=320, height=180), SOS scan payload, and EOI.
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    0x00, 0xb4, // height 180
    0x01, 0x40, // width 320
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0xaa, 0xbb, 0xcc,
    0xff, 0xd9,
  ]);
  expect(parseStaticImageDimensions(jpeg)).toEqual({ width: 320, height: 180 });
  // Truncated JPEG missing SOS/EOI must return null.
  expect(parseStaticImageDimensions(jpeg.subarray(0, 21))).toBeNull();
  expect(parseStaticImageDimensions(jpeg.subarray(0, jpeg.length - 2))).toBeNull();

  // WebP VP8X static (with complete RIFF size + VP8L bitstream chunk) vs header-only/truncated/animated WebP.
  const vp8lPayload = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00, 0x00]); // 5-byte VP8L header + 1+ byte bitstream
  const webpStatic = Buffer.alloc(30 + 8 + vp8lPayload.length);
  webpStatic.write("RIFF", 0, "ascii");
  webpStatic.writeUInt32LE(webpStatic.length - 8, 4);
  webpStatic.write("WEBP", 8, "ascii");
  webpStatic.write("VP8X", 12, "ascii");
  webpStatic.writeUInt32LE(10, 16);
  webpStatic[20] = 0x10; // alpha only, no animation
  webpStatic[24] = 0x7f; webpStatic[25] = 0x02; webpStatic[26] = 0x00; // width = 640 (639 + 1)
  webpStatic[27] = 0x67; webpStatic[28] = 0x01; webpStatic[29] = 0x00; // height = 360 (359 + 1)
  webpStatic.write("VP8L", 30, "ascii");
  webpStatic.writeUInt32LE(vp8lPayload.length, 34);
  vp8lPayload.copy(webpStatic, 38);
  expect(parseStaticImageDimensions(webpStatic)).toEqual({ width: 640, height: 360 });

  // F-013: 30-byte header-only VP8 WebP (10-byte frame header with zero compressed pixel data) MUST return null.
  const headerOnlyVp8 = Buffer.alloc(30);
  headerOnlyVp8.write("RIFF", 0, "ascii");
  headerOnlyVp8.writeUInt32LE(22, 4);
  headerOnlyVp8.write("WEBP", 8, "ascii");
  headerOnlyVp8.write("VP8 ", 12, "ascii");
  headerOnlyVp8.writeUInt32LE(10, 16);
  headerOnlyVp8[20] = 0x10; // keyframe, show_frame=1, first_part_size=0
  headerOnlyVp8[23] = 0x9d; headerOnlyVp8[24] = 0x01; headerOnlyVp8[25] = 0x2a;
  headerOnlyVp8.writeUInt16LE(1, 26);
  headerOnlyVp8.writeUInt16LE(1, 28);
  expect(parseStaticImageDimensions(headerOnlyVp8)).toBeNull();

  // Header-only 5-byte VP8L with zero compressed bitstream MUST also return null.
  const headerOnlyVp8l = Buffer.alloc(26);
  headerOnlyVp8l.write("RIFF", 0, "ascii");
  headerOnlyVp8l.writeUInt32LE(18, 4);
  headerOnlyVp8l.write("WEBP", 8, "ascii");
  headerOnlyVp8l.write("VP8L", 12, "ascii");
  headerOnlyVp8l.writeUInt32LE(5, 16);
  headerOnlyVp8l[20] = 0x2f;
  expect(parseStaticImageDimensions(headerOnlyVp8l)).toBeNull();

  // Truncated WebP (missing bitstream chunk or shorter than RIFF length) must return null.
  expect(parseStaticImageDimensions(webpStatic.subarray(0, 30))).toBeNull();
  expect(parseStaticImageDimensions(webpStatic.subarray(0, webpStatic.length - 2))).toBeNull();

  const webpAnimated = Buffer.from(webpStatic);
  webpAnimated[20] = 0x02; // ANIM bit set
  expect(parseStaticImageDimensions(webpAnimated)).toBeNull();

  // Real bundled repo media files still take the pure-TS fast paths, while truncated prefixes are rejected!
  const realPng = await readFile(new URL("../../../public/logo.png", import.meta.url));
  const realPngDims = parseStaticImageDimensions(realPng);
  expect(realPngDims).not.toBeNull();
  expect(realPngDims!.width).toBeGreaterThan(0);

  const realWebp = await readFile(new URL("../../../public/visual/solo-studio-backdrop.webp", import.meta.url));
  const realWebpDims = parseStaticImageDimensions(realWebp);
  expect(realWebpDims).not.toBeNull();
  expect(realWebpDims!.width).toBeGreaterThan(0);
  expect(parseStaticImageDimensions(realWebp.subarray(0, 30))).toBeNull();
  expect(parseStaticImageDimensions(realWebp.subarray(0, realWebp.length - 16))).toBeNull();

  const realMp3 = await readFile(new URL("../../../public/visual/werewolf/opening-v1/door-effects.mp3", import.meta.url));
  expect(hasValidAudioContainerHeader(realMp3)).toBe(true);
  expect(hasValidAudioContainerHeader(realMp3, 5184)).toBe(true);
  // F-013: Truncated prefixes of a real MP3 (mid-frame 2048/2049 bytes, missing final byte,
  // AND frame-aligned removals of 576..4032 bytes) MUST ALL fail!
  expect(hasValidAudioContainerHeader(realMp3.subarray(0, 2048))).toBe(false);
  expect(hasValidAudioContainerHeader(realMp3.subarray(0, 2049))).toBe(false);
  expect(hasValidAudioContainerHeader(realMp3.subarray(0, realMp3.length - 1))).toBe(false);
  for (const removedBytes of [576, 1152, 2304, 4032]) {
    const truncated = realMp3.subarray(0, realMp3.length - removedBytes);
    expect(hasValidAudioContainerHeader(truncated)).toBe(false);
    expect(hasValidAudioContainerHeader(truncated, 5184)).toBe(false);
    expect(inspectAudioContainer(truncated, 5184)).toBe("corrupt");
  }
  // F-013 (Round 4): A frames-only Info header (byte-count flag cleared) missing even 1 final frame
  // (576 bytes = 36 ms, inside 45 ms duration tolerance) MUST be classified as "corrupt".
  const infoTagOffset = realMp3.indexOf(Buffer.from("Info", "ascii"));
  expect(infoTagOffset).toBeGreaterThan(0);
  const framesOnlyMp3 = Buffer.from(realMp3);
  const origInfoFlags = framesOnlyMp3.readUInt32BE(infoTagOffset + 4);
  framesOnlyMp3.writeUInt32BE(origInfoFlags & ~0x02, infoTagOffset + 4);
  expect(inspectAudioContainer(framesOnlyMp3, 5184)).toBe("valid");
  const framesOnlyMissingOneFrame = framesOnlyMp3.subarray(0, framesOnlyMp3.length - 576);
  expect(hasValidAudioContainerHeader(framesOnlyMissingOneFrame, 5184)).toBe(false);
  expect(inspectAudioContainer(framesOnlyMissingOneFrame, 5184)).toBe("corrupt");
  // An Info-only MP3 with zero audio frames (only frame 0) MUST be "corrupt".
  const id3Size =
    ((realMp3[6]! & 0x7f) << 21) |
    ((realMp3[7]! & 0x7f) << 14) |
    ((realMp3[8]! & 0x7f) << 7) |
    (realMp3[9]! & 0x7f);
  const infoFrameOnly = Buffer.from(realMp3.subarray(0, 10 + id3Size + 576));
  infoFrameOnly.writeUInt32BE(0, infoTagOffset + 8); // declaredFrames = 0
  infoFrameOnly.writeUInt32BE(576, infoTagOffset + 12); // declaredBytes = 576
  expect(inspectAudioContainer(infoFrameOnly)).toBe("corrupt");
  // Missing 90 of 145 audio frames (55 audio frames + 1 Info frame remaining) MUST be "corrupt".
  const missing90FramesMp3 = realMp3.subarray(0, 10 + id3Size + 56 * 576);
  expect(inspectAudioContainer(missing90FramesMp3, 5184)).toBe("corrupt");
  // F-026: Complete MPEG audio with structurally valid trailing APEv2 metadata (header+footer,
  // footer-only, or APEv2 followed by ID3v1) MUST pass as "valid", while truncated audio + APEv2 stays "corrupt".
  const makeApeV2Tag = (withHeader: boolean) => {
    const key = Buffer.from("Title", "ascii");
    const val = Buffer.from("House Door", "utf8");
    const item = Buffer.alloc(8 + key.length + 1 + val.length);
    item.writeUInt32LE(val.length, 0);
    item.writeUInt32LE(0, 4);
    key.copy(item, 8);
    item[8 + key.length] = 0;
    val.copy(item, 8 + key.length + 1);
    const tagSize = item.length + 32;
    const makeBlock = (isHeader: boolean) => {
      const b = Buffer.alloc(32);
      b.write("APETAGEX", 0, "ascii");
      b.writeUInt32LE(2000, 8);
      b.writeUInt32LE(tagSize, 12);
      b.writeUInt32LE(1, 16);
      b.writeUInt32LE((((withHeader ? 0x80000000 : 0) | (isHeader ? 0x20000000 : 0)) >>> 0), 20);
      return b;
    };
    return withHeader ? Buffer.concat([makeBlock(true), item, makeBlock(false)]) : Buffer.concat([item, makeBlock(false)]);
  };
  const id3v1Footer = Buffer.alloc(128);
  id3v1Footer.write("TAG", 0, "ascii");
  const apeWithHeader = makeApeV2Tag(true);
  const apeFooterOnly = makeApeV2Tag(false);
  expect(inspectAudioContainer(Buffer.concat([realMp3, apeWithHeader]), 5184)).toBe("valid");
  expect(inspectAudioContainer(Buffer.concat([realMp3, apeFooterOnly]), 5184)).toBe("valid");
  expect(inspectAudioContainer(Buffer.concat([realMp3, apeWithHeader, id3v1Footer]), 5184)).toBe("valid");
  expect(inspectAudioContainer(Buffer.concat([realMp3.subarray(0, realMp3.length - 576), apeWithHeader]), 5184)).toBe("corrupt");
  expect(inspectAudioContainer(Buffer.concat([realMp3, apeWithHeader.subarray(0, 40)]), 5184)).toBe("corrupt");
  // F-027: Equal-length replacement of the final audio bytes with a valid APEv2 tag (header+footer or footer-only)
  // or an ID3v1 tag MUST reject the truncated final frame as "corrupt" rather than crossing the tag boundary.
  expect(
    inspectAudioContainer(Buffer.concat([realMp3.subarray(0, realMp3.length - apeWithHeader.length), apeWithHeader]), 5184),
  ).toBe("corrupt");
  expect(
    inspectAudioContainer(Buffer.concat([realMp3.subarray(0, realMp3.length - apeFooterOnly.length), apeFooterOnly]), 5184),
  ).toBe("corrupt");
  expect(
    inspectAudioContainer(Buffer.concat([realMp3.subarray(0, realMp3.length - id3v1Footer.length), id3v1Footer]), 5184),
  ).toBe("corrupt");
  // Headerless raw CBR MP3 (ID3v2 + Info header frame stripped) passes with its true duration,
  // and fails when truncated by 2 complete frames (1152 bytes = 72 ms) against expectedDurationMs.
  const rawCbrMp3 = realMp3.subarray(10 + id3Size + 576);
  const rawCbrDurationMs = Math.round((rawCbrMp3.length / 576) * 36);
  expect(hasValidAudioContainerHeader(rawCbrMp3, rawCbrDurationMs)).toBe(true);
  expect(hasValidAudioContainerHeader(rawCbrMp3.subarray(0, rawCbrMp3.length - 1152), rawCbrDurationMs)).toBe(false);

  // Real bundled WAV passes cleanly, while truncated WAV fails.
  const realWav = await readFile(new URL("../../../public/music/unlock.wav", import.meta.url));
  expect(hasValidAudioContainerHeader(realWav)).toBe(true);
  expect(hasValidAudioContainerHeader(realWav.subarray(0, realWav.length - 8))).toBe(false);

  // F-013: Two-page header-only Ogg container (BOS + comment header, no EOS / no audio granule) MUST fail!
  const makeOggPage = (headerType: number, granuleLo: number, payload: Uint8Array) => {
    const page = Buffer.alloc(27 + 1 + payload.length);
    page.write("OggS", 0, "ascii");
    page[4] = 0;
    page[5] = headerType;
    page.writeUInt32LE(granuleLo, 6);
    page.writeUInt32LE(0, 10);
    page[26] = 1;
    page[27] = payload.length;
    page.set(payload, 28);
    return page;
  };
  const validOpusHead = Buffer.concat([
    Buffer.from("OpusHead"),
    Buffer.from([1, 2, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]),
  ]);
  const headerOnlyOgg = Buffer.concat([
    makeOggPage(0x02, 0, validOpusHead),
    makeOggPage(0x00, 0, Buffer.from("OpusTags12345678")),
  ]);
  expect(hasValidAudioContainerHeader(headerOnlyOgg)).toBe(false);
  // Complete 3-page Opus Ogg with BOS + headers + positive granule EOS (48000 samples = 1000 ms) passes
  // when duration matches, and rejects mismatched expectedDurationMs or 1-byte truncation!
  const completeOgg = Buffer.concat([
    headerOnlyOgg,
    makeOggPage(0x04, 48000, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])),
  ]);
  expect(hasValidAudioContainerHeader(completeOgg)).toBe(true);
  expect(hasValidAudioContainerHeader(completeOgg, 1000)).toBe(true);
  expect(hasValidAudioContainerHeader(completeOgg, 1500)).toBe(false);
  expect(hasValidAudioContainerHeader(completeOgg.subarray(0, completeOgg.length - 1))).toBe(false);
});

test("ReplayAssets.cache trusts verified complete audio, rejects truncated matching-hash containers via ffprobe, and prefetches concurrently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-assets-r37-"));
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
  );
  // Real bundled MP3 file so complete frame sync & length checks pass cleanly.
  const audioBytes = await readFile(new URL("../../../public/visual/werewolf/opening-v1/door-effects.mp3", import.meta.url));
  const audioHash = sha256(audioBytes);
  // Truncated ID3v2 header + 4 arbitrary non-MPEG bytes (must NOT pass hasValidAudioContainerHeader).
  const truncatedId3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  // Truncated RIFF WAVE header claiming 1000 bytes of data with none present.
  const truncatedWav = Buffer.alloc(44);
  truncatedWav.write("RIFF", 0, "ascii");
  truncatedWav.writeUInt32LE(1036, 4);
  truncatedWav.write("WAVE", 8, "ascii");
  truncatedWav.write("fmt ", 12, "ascii");
  truncatedWav.writeUInt32LE(16, 16);
  truncatedWav.writeUInt16LE(1, 20);
  truncatedWav.writeUInt16LE(1, 22);
  truncatedWav.writeUInt32LE(24000, 24);
  truncatedWav.writeUInt16LE(2, 32);
  truncatedWav.write("data", 36, "ascii");
  truncatedWav.writeUInt32LE(1000, 40);
  // Truncated 24-byte PNG & 30-byte WebP.
  const truncatedPng = pngBytes.subarray(0, 24);
  const truncatedWebp = Buffer.alloc(30);
  truncatedWebp.write("RIFF", 0, "ascii");
  truncatedWebp.writeUInt32LE(200, 4);
  truncatedWebp.write("WEBP", 8, "ascii");
  truncatedWebp.write("VP8X", 12, "ascii");
  truncatedWebp.writeUInt32LE(10, 16);
  // F-013: 30-byte header-only VP8 WebP (zero pixel data) & 2-page header-only Ogg & truncated real MP3.
  const headerOnlyVp8 = Buffer.alloc(30);
  headerOnlyVp8.write("RIFF", 0, "ascii");
  headerOnlyVp8.writeUInt32LE(22, 4);
  headerOnlyVp8.write("WEBP", 8, "ascii");
  headerOnlyVp8.write("VP8 ", 12, "ascii");
  headerOnlyVp8.writeUInt32LE(10, 16);
  headerOnlyVp8[20] = 0x10;
  headerOnlyVp8[23] = 0x9d; headerOnlyVp8[24] = 0x01; headerOnlyVp8[25] = 0x2a;
  headerOnlyVp8.writeUInt16LE(1, 26);
  headerOnlyVp8.writeUInt16LE(1, 28);
  const truncatedMp3Prefix = audioBytes.subarray(0, 2048);
  const mp3InfoTagOffset = audioBytes.indexOf(Buffer.from("Info", "ascii"));
  const framesOnlyTruncatedMp3 = Buffer.from(audioBytes.subarray(0, audioBytes.length - 576));
  framesOnlyTruncatedMp3.writeUInt32BE(
    framesOnlyTruncatedMp3.readUInt32BE(mp3InfoTagOffset + 4) & ~0x02,
    mp3InfoTagOffset + 4,
  );
  const mp3Id3Size =
    ((audioBytes[6]! & 0x7f) << 21) |
    ((audioBytes[7]! & 0x7f) << 14) |
    ((audioBytes[8]! & 0x7f) << 7) |
    (audioBytes[9]! & 0x7f);
  const missing90FramesMp3 = audioBytes.subarray(0, 10 + mp3Id3Size + 56 * 576);
  const makeHeaderOnlyOgg = () => {
    const mk = (ht: number, body: string) => {
      const b = Buffer.from(body);
      const p = Buffer.alloc(28 + b.length);
      p.write("OggS", 0, "ascii");
      p[5] = ht;
      p[26] = 1;
      p[27] = b.length;
      b.copy(p, 28);
      return p;
    };
    return Buffer.concat([mk(0x02, "OpusHead12345678"), mk(0x00, "OpusTags12345678")]);
  };
  const headerOnlyOgg = makeHeaderOnlyOgg();

  expect(hasValidAudioContainerHeader(truncatedId3)).toBe(false);
  expect(hasValidAudioContainerHeader(truncatedWav)).toBe(false);
  expect(hasValidAudioContainerHeader(truncatedMp3Prefix)).toBe(false);
  expect(hasValidAudioContainerHeader(headerOnlyOgg)).toBe(false);
  expect(parseStaticImageDimensions(headerOnlyVp8)).toBeNull();

  const garbageAudioBytes = Buffer.from("not-valid-audio-bytes");
  const garbageAudioHash = sha256(garbageAudioBytes);
  let activeFetches = 0;
  let maxConcurrentFetches = 0;

  const fetcher = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    activeFetches++;
    maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
    await new Promise((resolve) => setTimeout(resolve, 20));
    activeFetches--;
    if (url.pathname === "/api/audio/corrupt-container") {
      return new Response(garbageAudioBytes, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.pathname === "/api/audio/truncated-id3") {
      return new Response(truncatedId3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.pathname === "/api/audio/truncated-wav") {
      return new Response(truncatedWav, { status: 200, headers: { "Content-Type": "audio/wav" } });
    }
    if (url.pathname === "/api/img/truncated-png") {
      return new Response(truncatedPng, { status: 200, headers: { "Content-Type": "image/png" } });
    }
    if (url.pathname === "/api/img/truncated-webp") {
      return new Response(truncatedWebp, { status: 200, headers: { "Content-Type": "image/webp" } });
    }
    if (url.pathname === "/api/img/header-only-vp8") {
      return new Response(headerOnlyVp8, { status: 200, headers: { "Content-Type": "image/webp" } });
    }
    if (url.pathname === "/api/audio/header-only-ogg") {
      return new Response(headerOnlyOgg, { status: 200, headers: { "Content-Type": "audio/ogg" } });
    }
    if (url.pathname === "/api/audio/truncated-mp3") {
      return new Response(truncatedMp3Prefix, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.pathname === "/api/audio/frames-only-truncated-mp3") {
      return new Response(framesOnlyTruncatedMp3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.pathname === "/api/audio/missing-90-frames-mp3") {
      return new Response(missing90FramesMp3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.pathname.startsWith("/api/audio/")) {
      return new Response(audioBytes, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    return new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
  }, { preconnect: fetch.preconnect });

  try {
    const assets = new ReplayAssets(dir, dir, new URL("http://127.0.0.1:3000"), AbortSignal.timeout(10000), undefined, fetcher);

    // Verified audio metadata with valid complete container stream + matching duration succeeds without ffprobe.
    const audioKey = await assets.cache("/api/audio/v1", false, { sha256: audioHash, durationMs: 5184 });
    expect(assets.table[audioKey]).toEqual({
      path: `assets/${audioHash}`,
      sha256: audioHash,
      mediaType: "audio",
      durationMs: 5184,
    });
    await expect(
      assets.cache("/api/audio/v2", false, { sha256: "0".repeat(64), durationMs: 5184 }),
    ).rejects.toThrow("Generated audio failed integrity validation");
    // Unrecognized or truncated container bytes EVEN WITH MATCHING HASH fall back to ffprobe and fail closed.
    await expect(
      assets.cache("/api/audio/corrupt-container", false, { sha256: garbageAudioHash, durationMs: 2450 }),
    ).rejects.toThrow();
    await expect(
      assets.cache("/api/audio/truncated-id3", false, { sha256: sha256(truncatedId3), durationMs: 2450 }),
    ).rejects.toThrow();
    await expect(
      assets.cache("/api/audio/truncated-wav", false, { sha256: sha256(truncatedWav), durationMs: 2450 }),
    ).rejects.toThrow();
    await expect(
      assets.cache("/api/audio/header-only-ogg", false, { sha256: sha256(headerOnlyOgg), durationMs: 2450 }),
    ).rejects.toThrow();
    // F-013 (Round 4): Proven truncated MP3s (mid-frame prefix, frames-only Info missing 1 frame,
    // AND 55/145-frame copy whose stale Info header still fools ffprobe's format.duration into 5.184s)
    // MUST ALL fail closed outright with "Generated audio failed integrity validation".
    await expect(
      assets.cache("/api/audio/truncated-mp3", false, {
        sha256: sha256(truncatedMp3Prefix),
        durationMs: 5184,
      }),
    ).rejects.toThrow("Generated audio failed integrity validation");
    await expect(
      assets.cache("/api/audio/frames-only-truncated-mp3", false, {
        sha256: sha256(framesOnlyTruncatedMp3),
        durationMs: 5184,
      }),
    ).rejects.toThrow("Generated audio failed integrity validation");
    await expect(
      assets.cache("/api/audio/missing-90-frames-mp3", false, {
        sha256: sha256(missing90FramesMp3),
        durationMs: 5184,
      }),
    ).rejects.toThrow("Generated audio failed integrity validation");
    await expect(assets.cache("/api/img/truncated-png")).rejects.toThrow();
    await expect(assets.cache("/api/img/truncated-webp")).rejects.toThrow();
    await expect(assets.cache("/api/img/header-only-vp8")).rejects.toThrow();

    // Static PNGs prefetch concurrently without ffprobe.
    await assets.prefetch(["/api/img/1", "/api/img/2", "/api/img/3", "/api/img/4", "/api/img/5"], 5);
    expect(maxConcurrentFetches).toBeGreaterThanOrEqual(3);
    const pngKey = await assets.cache("/api/img/1");
    expect(assets.table[pngKey]).toMatchObject({ mediaType: "image", width: 1, height: 1 });

    // Local unverified files still run ffprobe (corrupt bytes must fail decoding rather than trusting metadata).
    const badLocal = join(dir, "corrupt-upload.mp3");
    await writeFile(badLocal, garbageAudioBytes);
    await expect(assets.cache(badLocal, true, { sha256: garbageAudioHash, durationMs: 2450 })).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshotStageArt creates independent immutable copies whose digests survive subsequent public edits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-stage-art-immutable-"));
  const publicDir = join(dir, "public");
  const bundleDir = join(dir, "bundle");
  try {
    for (const sub of ["avatars/personas", "visual", "house-highlights"]) {
      await mkdir(join(publicDir, sub), { recursive: true });
    }
    const originalLogo = Buffer.from("original-logo-bytes-v1");
    const originalPersona = Buffer.from("original-persona-bytes-v1");
    await writeFile(join(publicDir, "logo.png"), originalLogo);
    await writeFile(join(publicDir, "avatars/personas/p1.png"), originalPersona);
    await writeFile(join(publicDir, "visual/bg.png"), Buffer.from("bg-v1"));
    await writeFile(join(publicDir, "house-highlights/card.png"), Buffer.from("card-v1"));

    const snapshot = await snapshotStageArt(publicDir, bundleDir);
    expect(snapshot["static/logo.png"]).toBe(sha256(originalLogo));
    expect(snapshot["static/avatars/personas/p1.png"]).toBe(sha256(originalPersona));

    // Mutate source files in-place inside publicDir -> saved bundle copies must remain unchanged!
    await writeFile(join(publicDir, "logo.png"), Buffer.from("MUTATED-IN-PLACE-LOGO"));
    await writeFile(join(publicDir, "avatars/personas/p1.png"), Buffer.from("MUTATED-IN-PLACE-PERSONA"));

    const frozenLogo = await readFile(join(bundleDir, "static/logo.png"));
    const frozenPersona = await readFile(join(bundleDir, "static/avatars/personas/p1.png"));
    expect(frozenLogo).toEqual(originalLogo);
    expect(sha256(frozenLogo)).toBe(snapshot["static/logo.png"]);
    expect(frozenPersona).toEqual(originalPersona);
    expect(sha256(frozenPersona)).toBe(snapshot["static/avatars/personas/p1.png"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runWithConcurrency and attachGeneratedAudio cancel and await active sibling workers before rejecting", async () => {
  let siblingSettled = false;
  let siblingSawAbort = false;
  let startedCount = 0;

  await expect(
    runWithConcurrency([0, 1, 2, 3], 2, async (item, _index, workerSignal) => {
      startedCount++;
      if (item === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("worker-0-boom");
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          siblingSettled = true;
          resolve();
        }, 60);
        workerSignal.addEventListener("abort", () => {
          siblingSawAbort = true;
          setTimeout(() => {
            clearTimeout(timer);
            siblingSettled = true;
            resolve();
          }, 25);
        }, { once: true });
      });
    }),
  ).rejects.toThrow("worker-0-boom");

  // Sibling MUST have completely settled BEFORE runWithConcurrency rejected, and items 2..3 must never start.
  expect(siblingSettled).toBe(true);
  expect(siblingSawAbort).toBe(true);
  expect(startedCount).toBe(2);

  // Verify attachGeneratedAudio obeys the same completion discipline.
  let audioSiblingDone = false;
  let audioSiblingAborted = false;
  const makeMoment = (id: string) => ({
    id,
    segments: [{
      momentId: id,
      label: id,
      music: null,
      source: { kind: "puzzler" as const, momentId: id, ordinal: 0 },
      timing: { key: id, kind: "speech" as const, baseDurationMs: 1000, speech: null, thinking: null },
      speech: { messageId: id, speakerId: "p1", speaker: "P1", text: `Line ${id}` },
      picture: {
        kind: "puzzler" as const,
        gameId: "g1",
        moment: {
          id,
          ordinal: 0,
          scene: { kind: "conversation" as const, title: "T" },
          speech: {
            speakerId: "p1",
            previousSpeakerId: null,
            channelKind: "lobby" as const,
            participants: ["p1"],
            text: `Line ${id}`,
            addressedPlayerId: null,
            replyToPlayerId: null,
          },
        },
        seats: [],
        boardMode: "auto" as const,
      },
    }],
  });
  await expect(
    attachGeneratedAudio({
      source: [makeMoment("m1"), makeMoment("m2")],
      selectedIds: ["m1", "m2"],
      publication: {
        id: "t1",
        clips: [
          { momentId: "m1", speakerId: "p1", textHash: sha256("Line m1"), versionId: "v1", sha256: "a".repeat(64), durationMs: 1000, url: "/api/a1" },
          { momentId: "m2", speakerId: "p1", textHash: sha256("Line m2"), versionId: "v2", sha256: "b".repeat(64), durationMs: 1000, url: "/api/a2" },
        ],
      },
      hash: sha256,
      concurrency: 2,
      asset: async (clip, workerSignal) => {
        if (clip.momentId === "m1") {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("clip-m1-failed");
        }
        await new Promise<void>((resolve) => {
          workerSignal?.addEventListener("abort", () => {
            audioSiblingAborted = true;
            setTimeout(() => {
              audioSiblingDone = true;
              resolve();
            }, 25);
          }, { once: true });
        });
        return { path: "assets/x", sha256: clip.sha256, mediaType: "audio", durationMs: 1000 };
      },
    }),
  ).rejects.toThrow("clip-m1-failed");
  expect(audioSiblingAborted).toBe(true);
  expect(audioSiblingDone).toBe(true);
});

test("workerMediaFetch resolves large capability URL batches in chunks of 200 via POST /media-urls and propagates request signals", async () => {
  const batchSizes: number[] = [];
  const directHits: string[] = [];
  let sawSignalAbortedOnFetch = false;

  const mockFetcher = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/internal/renders/job-1/media-urls" && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body)) as { paths: string[] };
      batchSizes.push(parsed.paths.length);
      const downloads = Object.fromEntries(
        parsed.paths.map((p, idx) => [p, { url: `https://s3.mock.invalid/${batchSizes.length}/${idx}`, contentType: "audio/mpeg" }]),
      );
      return Response.json({ downloads });
    }
    if (url.origin === "https://s3.mock.invalid") {
      if (init?.signal?.aborted) sawSignalAbortedOnFetch = true;
      directHits.push(url.pathname);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    return new Response("Not found", { status: 404 });
  }, { preconnect: fetch.preconnect });

  const jobAbort = new AbortController();
  const scopedFetch = workerMediaFetch(
    new URL("http://127.0.0.1:3001"),
    "job-1",
    "a".repeat(64),
    jobAbort.signal,
    undefined,
    mockFetcher,
    {},
  );
  const paths = Array.from({ length: 245 }, (_, i) => `/api/admin/production/games/g1/audio/v-${i}?audience=public&thinking=off`);
  await scopedFetch.prefetchUrls!(paths);
  expect(batchSizes).toEqual([200, 45]);

  // Subsequent fetch uses the resolved direct S3 URL and preserves caller-supplied init.signal.
  const callAbort = new AbortController();
  callAbort.abort();
  await scopedFetch("http://127.0.0.1:3001/api/admin/production/games/g1/audio/v-0?audience=public&thinking=off", { signal: callAbort.signal });
  expect(directHits).toEqual(["/1/0"]);
  expect(sawSignalAbortedOnFetch).toBe(true);
});
