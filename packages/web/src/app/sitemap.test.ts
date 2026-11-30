import { afterEach, describe, expect, test } from "bun:test";
import sitemap from "./sitemap";
import { getAllPosts } from "../lib/updates";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("sitemap", () => {
  test("lists public entry points, published updates and current seasons without duplicates", async () => {
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.credentials).toBe("omit");
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/api/seasons") return Response.json({ seasons: [{ slug: "season-0" }, { slug: "a season" }] });
      if (url.pathname === "/api/public/postgame-trailers") return Response.json({
        schemaVersion: 1,
        trailers: [{ slug: "video & slug", media: {
          schemaVersion: 1,
          mediaType: "house_highlights_trailer",
          status: "ready",
          renderVersion: 3,
          durationSeconds: 19.8,
          publishedAt: "2026-11-29T12:34:56.000Z",
          preview: { title: "Game & Trailer", description: "A <published> clip & safe." },
          video: { url: "https://media.example.test/trailer.mp4?version=1&quality=full", contentType: "video/mp4", width: 1920, height: 1080 },
          poster: { url: "https://media.example.test/poster.png", contentType: "image/png", altText: "A trailer poster" },
          captions: { url: "https://media.example.test/captions.vtt", contentType: "text/vtt", language: "en", label: "English" },
          manifest: { url: "https://media.example.test/manifest.json", contentType: "application/json" },
        } }],
      });
      throw new Error(`Unexpected sitemap request: ${url.pathname}`);
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;
    const entries = await sitemap();
    const urls = entries.map((entry) => entry.url);
    expect(urls).toContain("https://thehouse.game");
    expect(urls).toContain("https://thehouse.game/games");
    expect(urls).toContain("https://thehouse.game/rules?game=werewolf");
    expect(urls).toContain("https://thehouse.game/seasons?season=season-0");
    expect(urls).toContain("https://thehouse.game/games/season/season-0");
    expect(urls).toContain("https://thehouse.game/seasons?season=a%20season");
    expect(urls).toContain("https://thehouse.game/games/season/a%20season");
    expect(urls).toContain("https://thehouse.game/games/video%20%26%20slug/trailer");
    const videoEntry = entries.find((entry) => entry.url === "https://thehouse.game/games/video%20%26%20slug/trailer");
    expect(videoEntry?.videos).toEqual([{
      title: "Game &amp; Trailer",
      description: "A &lt;published&gt; clip &amp; safe.",
      thumbnail_loc: "https://media.example.test/poster.png",
      content_loc: "https://media.example.test/trailer.mp4?version=1&amp;quality=full",
      duration: 19.8,
      publication_date: "2026-11-29T12:34:56.000Z",
    }]);
    for (const post of getAllPosts()) {
      expect(urls).toContain(`https://thehouse.game/updates/${encodeURIComponent(post.slug)}`);
    }
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.every((url) => url.startsWith("https://thehouse.game"))).toBe(true);
    expect(urls.some((url) => /\/(admin|dashboard|auth)(\/|$)/.test(url))).toBe(false);
  });

  test("fails clearly when public seasons cannot be read", async () => {
    globalThis.fetch = Object.assign(async () => new Response("Unavailable", { status: 503 }), { preconnect: originalFetch.preconnect }) as typeof fetch;
    await expect(sitemap()).rejects.toThrow();
    globalThis.fetch = Object.assign(async () => Response.json({ seasons: [{ slug: "" }] }), { preconnect: originalFetch.preconnect }) as typeof fetch;
    await expect(sitemap()).rejects.toThrow("Invalid public season slug");
  });
});
