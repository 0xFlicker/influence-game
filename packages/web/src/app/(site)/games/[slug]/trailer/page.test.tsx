import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import TrailerWatchPage, { generateMetadata } from "./page";

const originalFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = originalFetch; });

function mockTrailerApi(options: { gameStatus?: string; visibility?: string; mediaStatus?: string; missingGame?: boolean } = {}) {
  const slug = "bright-fox-river";
  const game = {
    id: "game-1",
    slug,
    gameKind: "influence",
    status: options.gameStatus ?? "completed",
    visibility: options.visibility ?? "public",
    title: "Bright Fox River",
    description: "The House game page.",
    coverUrl: null,
  };
  const media = options.mediaStatus && options.mediaStatus !== "ready"
    ? { schemaVersion: 1, mediaType: "house_highlights_trailer", status: options.mediaStatus }
    : {
        schemaVersion: 1,
        mediaType: "house_highlights_trailer",
        status: "ready",
        renderVersion: 3,
        durationSeconds: 19.8,
        publishedAt: "2026-11-29T12:34:56.000Z",
        preview: { title: "Bright Fox River: Final Vote", description: "A close vote turns a quiet game into a sharp finish." },
        video: { url: "https://media.example.test/trailer.mp4", contentType: "video/mp4", width: 1920, height: 1080 },
        poster: { url: "https://media.example.test/poster.png", contentType: "image/png", altText: "The cast before the final vote" },
        captions: { url: "https://media.example.test/captions.vtt", contentType: "text/vtt", language: "en", label: "English" },
        manifest: { url: "https://media.example.test/manifest.json", contentType: "application/json" },
      };

  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(init?.cache).toBe("no-store");
    if (url.pathname === `/api/game-entries/${slug}/card`) {
      return options.missingGame ? new Response("Not found", { status: 404 }) : Response.json(game);
    }
    if (url.pathname === `/api/games/${slug}/postgame/media`) {
      expect(init?.credentials).toBe("omit");
      return Response.json(media);
    }
    throw new Error(`Unexpected trailer page request: ${url.pathname}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
}

describe("trailer watch page", () => {
  test("renders a public trailer in the initial HTML with matching video metadata", async () => {
    mockTrailerApi();
    const props = { params: Promise.resolve({ slug: "bright-fox-river" }) };
    const metadata = await generateMetadata(props);
    expect(metadata.title).toBe("Bright Fox River: Final Vote trailer — The House");
    expect(metadata.description).toBe("A close vote turns a quiet game into a sharp finish.");
    expect(metadata.alternates?.canonical).toBe("/games/bright-fox-river/trailer");
    expect(metadata.robots).toEqual({ index: true, follow: true });
    expect(metadata.openGraph).toMatchObject({ type: "video.other", url: "/games/bright-fox-river/trailer" });
    expect(metadata.twitter).toMatchObject({ card: "summary_large_image", images: ["https://media.example.test/poster.png"] });

    const html = renderToStaticMarkup(await TrailerWatchPage(props));
    expect(html).toContain("<h1");
    expect(html).toContain("Bright Fox River: Final Vote");
    expect(html).toContain("A close vote turns a quiet game into a sharp finish.");
    expect(html).toContain('<video class="block aspect-video w-full bg-black" controls="" preload="metadata" crossorigin="anonymous" playsInline=""');
    expect(html).toContain('poster="https://media.example.test/poster.png"');
    expect(html).toContain('src="https://media.example.test/trailer.mp4"');
    expect(html).toContain('href="/games/bright-fox-river"');

    const jsonLdText = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    expect(jsonLdText).toBeTruthy();
    expect(JSON.parse(jsonLdText!)).toEqual({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: "Bright Fox River: Final Vote",
      description: "A close vote turns a quiet game into a sharp finish.",
      thumbnailUrl: ["https://media.example.test/poster.png"],
      uploadDate: "2026-11-29T12:34:56.000Z",
      duration: "PT19.8S",
      contentUrl: "https://media.example.test/trailer.mp4",
    });
  });

  test("does not publish an indexable watch page for an unpublished trailer", async () => {
    mockTrailerApi({ mediaStatus: "queued" });
    const props = { params: Promise.resolve({ slug: "bright-fox-river" }) };
    const metadata = await generateMetadata(props);
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.alternates?.canonical).toBeUndefined();
    await expect(TrailerWatchPage(props)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  test("returns a clean 404 for a removed game or trailer", async () => {
    mockTrailerApi({ missingGame: true });
    const props = { params: Promise.resolve({ slug: "bright-fox-river" }) };
    expect((await generateMetadata(props)).robots).toEqual({ index: false, follow: false });
    await expect(TrailerWatchPage(props)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");

    mockTrailerApi({ mediaStatus: "removed" });
    expect((await generateMetadata(props)).robots).toEqual({ index: false, follow: false });
    await expect(TrailerWatchPage(props)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  test("keeps an unpublished game out of the watch page even if old media remains ready", async () => {
    mockTrailerApi({ gameStatus: "in_progress" });
    const props = { params: Promise.resolve({ slug: "bright-fox-river" }) };
    expect((await generateMetadata(props)).robots).toEqual({ index: false, follow: false });
    await expect(TrailerWatchPage(props)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  test("keeps unlisted games private even when their trailer was previously ready", async () => {
    mockTrailerApi({ visibility: "unlisted" });
    const props = { params: Promise.resolve({ slug: "bright-fox-river" }) };
    expect((await generateMetadata(props)).robots).toEqual({ index: false, follow: false });
    await expect(TrailerWatchPage(props)).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });
});
