import { test, expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundlePath, fetchReplay, parseStaticImageDimensions, ReplayAssets, sha256 } from "./assets";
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

test("parseStaticImageDimensions reads PNG, JPEG, and WebP headers and skips animated PNG/WebP", () => {
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
  );
  expect(parseStaticImageDimensions(png1x1)).toEqual({ width: 1, height: 1 });

  // Synthetic APNG carrying acTL before IDAT must return null (falls back to ffprobe).
  const apng = Buffer.concat([
    png1x1.subarray(0, 33),
    Buffer.from([0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]),
    png1x1.subarray(33),
  ]);
  expect(parseStaticImageDimensions(apng)).toBeNull();

  // Minimal JPEG with SOF0 (width=320, height=180)
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    0x00, 0xb4, // height 180
    0x01, 0x40, // width 320
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  expect(parseStaticImageDimensions(jpeg)).toEqual({ width: 320, height: 180 });

  // WebP VP8X static vs animated
  const webpStatic = Buffer.alloc(30);
  webpStatic.write("RIFF", 0, "ascii");
  webpStatic.write("WEBP", 8, "ascii");
  webpStatic.write("VP8X", 12, "ascii");
  webpStatic[20] = 0x10; // alpha only, no animation
  webpStatic[24] = 0x7f; webpStatic[25] = 0x02; webpStatic[26] = 0x00; // width = 640 (639 + 1)
  webpStatic[27] = 0x67; webpStatic[28] = 0x01; webpStatic[29] = 0x00; // height = 360 (359 + 1)
  expect(parseStaticImageDimensions(webpStatic)).toEqual({ width: 640, height: 360 });

  const webpAnimated = Buffer.from(webpStatic);
  webpAnimated[20] = 0x02; // ANIM bit set
  expect(parseStaticImageDimensions(webpAnimated)).toBeNull();
});

test("ReplayAssets.cache trusts verified audio metadata, parses static images without ffprobe, and prefetches concurrently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-assets-r37-"));
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
  );
  const audioBytes = Buffer.concat([
    // Valid ID3v2.3 header (tagSize = 0) + MPEG1 Layer3 128kbps 44.1kHz frame sync header + payload bytes
    Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]),
    Buffer.alloc(32, 0x55),
  ]);
  const audioHash = sha256(audioBytes);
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
    if (url.pathname.startsWith("/api/audio/")) {
      return new Response(audioBytes, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    return new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
  }, { preconnect: fetch.preconnect });

  try {
    const assets = new ReplayAssets(dir, dir, new URL("http://127.0.0.1:3000"), AbortSignal.timeout(10000), undefined, fetcher);

    // Verified audio metadata with valid container header succeeds without ffprobe and fails closed on hash mismatch.
    const audioKey = await assets.cache("/api/audio/v1", false, { sha256: audioHash, durationMs: 2450 });
    expect(assets.table[audioKey]).toEqual({
      path: `assets/${audioHash}`,
      sha256: audioHash,
      mediaType: "audio",
      durationMs: 2450,
    });
    await expect(
      assets.cache("/api/audio/v2", false, { sha256: "0".repeat(64), durationMs: 2450 }),
    ).rejects.toThrow("Generated audio failed integrity validation");
    // Unrecognized container bytes even with matching hash fall back to ffprobe and fail closed.
    await expect(
      assets.cache("/api/audio/corrupt-container", false, { sha256: garbageAudioHash, durationMs: 2450 }),
    ).rejects.toThrow();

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
