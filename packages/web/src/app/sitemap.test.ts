import { afterEach, describe, expect, test } from "bun:test";
import { resolveSitemap } from "next/dist/build/webpack/loaders/metadata/resolve-route-data";
import sitemap from "./sitemap";
import { getAllPosts } from "../lib/updates";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function mockSitemapEndpoints(options: {
  seasons?: Response | (() => Response);
  trailers?: Response | (() => Response);
} = {}) {
  const defaultTrailers = () => Response.json({
    schemaVersion: 1,
    generatedAt: "2026-11-29T13:00:00.000Z",
    trailers: [
      { slug: "restricted", gameKind: "puzzler" },
      { slug: "unsupported", gameKind: "future" },
      {
        slug: "video & slug",
        gameKind: "influence",
        gameTitle: "Bright & Bold",
        media: {
          status: "ready",
          durationSeconds: 19.8,
          publishedAt: "2026-11-29T12:34:56.000Z",
          preview: {
            title: "House Highlights",
            description: "A completed Influence game, told through the House.",
          },
          video: {
            url: "https://media.example.test/trailer.mp4?version=1&quality=full",
            contentType: "video/mp4",
            width: 1920,
            height: 1080,
          },
          poster: {
            url: "https://media.example.test/poster.png",
            contentType: "image/png",
            altText: "A trailer poster",
          },
        },
      },
      {
        slug: "lanterns-and-lies",
        gameKind: "werewolf",
        gameTitle: "Lanterns & Lies",
        media: {
          status: "ready",
          durationSeconds: 42.3,
          publishedAt: "2026-11-30T08:00:00.000Z",
          preview: {
            title: "Lanterns & Lies",
            description: "A <published> clip & safe.",
          },
          video: {
            url: "https://media.example.test/wolf.mp4",
            contentType: "video/mp4",
            width: 1920,
            height: 1080,
          },
          poster: {
            url: "https://media.example.test/wolf.png",
            contentType: "image/png",
            altText: "Werewolf cast",
          },
        },
      },
    ],
  });

  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.credentials).toBe("omit");
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/api/seasons") {
      if (typeof options.seasons === "function") return options.seasons();
      return options.seasons ?? Response.json({ seasons: [{ slug: "season-0" }, { slug: "a season" }] });
    }
    if (url.pathname === "/api/postgame/trailers") {
      if (typeof options.trailers === "function") return options.trailers();
      return options.trailers ?? defaultTrailers();
    }
    throw new Error(`Unexpected sitemap request: ${url.pathname}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
}

describe("sitemap", () => {
  test("lists public entry points, seasons, and canonical /games/[slug] Google video entries with integer durations and valid XML", async () => {
    mockSitemapEndpoints();
    const entries = await sitemap();
    const urls = entries.map((entry) => entry.url);

    expect(urls).toContain("https://thehouse.game");
    expect(urls).toContain("https://thehouse.game/games");
    expect(urls).toContain("https://thehouse.game/season-1");
    expect(urls).toContain("https://thehouse.game/season-1/create");
    expect(urls).toContain("https://thehouse.game/season-1/ai");
    expect(urls).toContain("https://thehouse.game/rules?game=werewolf");
    expect(urls).toContain("https://thehouse.game/seasons?season=season-0");
    expect(urls).toContain("https://thehouse.game/games/season/season-0");
    expect(urls).toContain("https://thehouse.game/seasons?season=a%20season");
    expect(urls).toContain("https://thehouse.game/games/season/a%20season");
    expect(urls).toContain("https://thehouse.game/games/video%20%26%20slug");
    expect(urls).toContain("https://thehouse.game/games/lanterns-and-lies");
    expect(urls.some((url) => url.endsWith("/trailer"))).toBe(false);
    expect(urls.some(url => url.includes("puzzler") || url.endsWith("/restricted") || url.endsWith("/unsupported"))).toBe(false);

    const influenceEntry = entries.find((entry) => entry.url === "https://thehouse.game/games/video%20%26%20slug");
    expect(influenceEntry?.videos).toEqual([{
      title: "Bright &amp; Bold — Influence Trailer",
      description:
        "Watch the House Highlights trailer for Bright &amp; Bold, an AI social strategy game of Influence at The House.",
      thumbnail_loc: "https://media.example.test/poster.png",
      content_loc: "https://media.example.test/trailer.mp4?version=1&amp;quality=full",
      duration: 20,
      publication_date: "2026-11-29T12:34:56.000Z",
      family_friendly: "yes",
    }]);

    const werewolfEntry = entries.find((entry) => entry.url === "https://thehouse.game/games/lanterns-and-lies");
    expect(werewolfEntry?.videos).toEqual([{
      title: "Lanterns &amp; Lies — Werewolf Trailer",
      description: "A &lt;published&gt; clip &amp; safe.",
      thumbnail_loc: "https://media.example.test/wolf.png",
      content_loc: "https://media.example.test/wolf.mp4",
      duration: 42,
      publication_date: "2026-11-30T08:00:00.000Z",
      family_friendly: "yes",
    }]);

    // Verify Next.js's actual sitemap XML serializer produces valid, non-double-escaped XML.
    const xml = resolveSitemap(entries);
    expect(xml).toContain('xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"');
    expect(xml).toContain("<loc>https://thehouse.game/games/video%20%26%20slug</loc>");
    expect(xml).toContain("<video:title>Bright &amp; Bold — Influence Trailer</video:title>");
    expect(xml).toContain("<video:content_loc>https://media.example.test/trailer.mp4?version=1&amp;quality=full</video:content_loc>");
    expect(xml).toContain("<video:duration>20</video:duration>");
    expect(xml).toContain("<video:duration>42</video:duration>");
    expect(xml).toContain("<video:family_friendly>yes</video:family_friendly>");
    expect(xml).not.toContain("&amp;amp;");
    expect(xml).not.toContain("<video:duration>19.8</video:duration>");

    for (const post of getAllPosts()) {
      expect(urls).toContain(`https://thehouse.game/updates/${encodeURIComponent(post.slug)}`);
    }
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.every((url) => url.startsWith("https://thehouse.game"))).toBe(true);
    expect(urls.some((url) => /\/(admin|dashboard|auth)(\/|$)/.test(url))).toBe(false);
  });

  test("fails clearly when public seasons or trailer snapshot cannot be read or contains invalid metadata", async () => {
    mockSitemapEndpoints({ seasons: () => new Response("Unavailable", { status: 503 }) });
    await expect(sitemap()).rejects.toThrow();

    mockSitemapEndpoints({ seasons: () => Response.json({ seasons: [{ slug: "" }] }) });
    await expect(sitemap()).rejects.toThrow("Invalid public season slug");

    mockSitemapEndpoints({ trailers: () => new Response("Unavailable", { status: 503 }) });
    await expect(sitemap()).rejects.toThrow();

    mockSitemapEndpoints({
      trailers: () => Response.json({
        schemaVersion: 1,
        trailers: [{
          slug: "bad-url",
          gameKind: "influence",
          gameTitle: "Bad Url",
          media: {
            status: "ready",
            durationSeconds: 15,
            publishedAt: "2026-11-29T12:34:56.000Z",
            preview: { title: "House Highlights", description: "Desc" },
            video: { url: "http://insecure.example.test/v.mp4", contentType: "video/mp4", width: 1920, height: 1080 },
            poster: { url: "https://media.example.test/p.png", contentType: "image/png", altText: "Poster" },
          },
        }],
      }),
    });
    await expect(sitemap()).rejects.toThrow("Invalid public trailer video URL");
  });
});
