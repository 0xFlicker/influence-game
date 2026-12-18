import { afterEach, describe, expect, test } from "bun:test";
import type { Metadata } from "next";
import { metadata as homeMetadata } from "../app/(site)/page";
import { metadata as updatesIndexMetadata } from "../app/(site)/updates/page";
import { generateMetadata as updatePostMetadata } from "../app/(site)/updates/[slug]/page";
import { metadata as seasonsMetadata } from "../app/(site)/seasons/page";
import { metadata as gamesFreeMetadata } from "../app/(site)/games/free/page";
import { metadata as gamesMetadata } from "../app/(site)/games/(library)/page";
import { metadata as gamesPublicMetadata } from "../app/(site)/games/public/page";
import { metadata as gamesOpenMetadata } from "../app/(site)/games/status/open/page";
import { generateMetadata as gamesTypeMetadata } from "../app/(site)/games/type/[kind]/page";
import { generateMetadata as gamesSeasonMetadata } from "../app/(site)/games/season/[seasonSlug]/page";
import { generateMetadata as rulesMetadata } from "../app/(site)/rules/page";
import { metadata as aboutMetadata } from "../app/(site)/about/page";
import { metadata as getMcpMetadata } from "../app/(site)/get-mcp/page";
import { metadata as season1Metadata } from "../app/(site)/season-1/page";
import { metadata as season1CreateMetadata } from "../app/(site)/season-1/create/page";
import { metadata as season1AiMetadata } from "../app/(site)/season-1/ai/page";
import { metadata as agentsCreateMetadata } from "../app/(site)/agents/create/page";
import { metadata as privacyMetadata } from "../app/(site)/privacy/page";
import { metadata as termsMetadata } from "../app/(site)/terms/page";
import { generateMetadata as championshipMetadata } from "../app/(site)/events/[slug]/page";
import { generateMetadata as siteLayoutMetadata } from "../app/(site)/layout";
import { getHighlightsShareMetadata } from "../lib/server-share-metadata";
import {
  extractUpdateLeadImage,
  resolveUpdateOgImage,
} from "../lib/updates-helpers";

const originalFetch = globalThis.fetch;
const originalWebBase = process.env.WEB_BASE_URL;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWebBase === undefined) delete process.env.WEB_BASE_URL;
  else process.env.WEB_BASE_URL = originalWebBase;
  const env = process.env as Record<string, string | undefined>;
  if (originalNodeEnv === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = originalNodeEnv;
});

function expectCompleteOgAndTwitter(meta: Metadata, expectedPath: string) {
  const title = typeof meta.title === "string" ? meta.title : undefined;
  const description = typeof meta.description === "string" ? meta.description : undefined;
  expect(title).toBeDefined();
  expect(description).toBeDefined();
  expect((description ?? "").length).toBeGreaterThan(10);
  expect(meta.alternates?.canonical).toBe(expectedPath);
  expect(meta.openGraph).toBeDefined();
  expect(meta.openGraph?.title).toBe(title);
  expect(meta.openGraph?.description).toBe(description);
  expect(meta.openGraph?.url).toBe(expectedPath);
  expect(meta.openGraph?.siteName).toBe("The House");
  const ogImages = Array.isArray(meta.openGraph?.images)
    ? meta.openGraph.images
    : meta.openGraph?.images
      ? [meta.openGraph.images]
      : [];
  expect(ogImages.length).toBeGreaterThan(0);
  const twitter = meta.twitter as {
    card?: string;
    title?: string;
    description?: string;
    images?: unknown;
  } | null | undefined;
  expect(twitter?.card).toBe("summary_large_image");
  expect(twitter?.title).toBe(title);
  expect(twitter?.description).toBe(description);
  expect(twitter?.images).toBeDefined();
}

describe("site Open Graph and Twitter metadata", () => {
  test("(site)/layout falls back to https://thehouse.game in production when WEB_BASE_URL is unset", async () => {
    delete process.env.WEB_BASE_URL;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    const meta = await siteLayoutMetadata();
    expect(meta.metadataBase?.toString()).toBe("https://thehouse.game/");
    expect(meta.openGraph?.siteName).toBe("The House");
  });

  test("/updates index has complete OG, Twitter, and canonical metadata", () => {
    expectCompleteOgAndTwitter(updatesIndexMetadata, "/updates");
    expect((updatesIndexMetadata.openGraph as { type?: string } | undefined)?.type).toBe("website");
  });

  test("/updates/[slug] emits article OG metadata with the post hero image and safe fallbacks", async () => {
    const latestMeta = await updatePostMetadata({
      params: Promise.resolve({ slug: "2026-12-10-thirty-new-studio-voices" }),
    });
    expectCompleteOgAndTwitter(latestMeta, "/updates/2026-12-10-thirty-new-studio-voices");
    const latestOg = latestMeta.openGraph as {
      type?: string;
      publishedTime?: string;
      tags?: string[];
      images?: Array<{ url: string; alt?: string }>;
    };
    expect(latestOg.type).toBe("article");
    expect(latestOg.publishedTime).toBe("2026-12-10T00:00:00.000Z");
    expect(latestOg.tags).toContain("audio");
    expect(latestOg.images?.[0]?.url).toBe("/updates/gemini-tts-voices/hero.webp");
    expect(latestOg.images?.[0]?.alt).toContain("Editorial control room");

    const mcpMeta = await updatePostMetadata({
      params: Promise.resolve({ slug: "2026-12-10-house-mcp-apps-visual-experience" }),
    });
    expectCompleteOgAndTwitter(mcpMeta, "/updates/2026-12-10-house-mcp-apps-visual-experience");
    const mcpOg = mcpMeta.openGraph as { images?: Array<{ url: string }> };
    expect(mcpOg.images?.[0]?.url).toBe("/updates/mcp-apps/games-catalog.png");

    // SVG-only post falls back to default House OG PNG
    const svgOnlyMeta = await updatePostMetadata({
      params: Promise.resolve({ slug: "2026-07-01-inside-the-house-agentic-architecture" }),
    });
    expectCompleteOgAndTwitter(
      svgOnlyMeta,
      "/updates/2026-07-01-inside-the-house-agentic-architecture",
    );
    const svgOnlyOg = svgOnlyMeta.openGraph as { images?: Array<{ url: string; width?: number; height?: number }> };
    expect(svgOnlyOg.images?.[0]?.url).toBe("/static/social/house-og.png");
    expect(svgOnlyOg.images?.[0]?.width).toBe(1200);
    expect(svgOnlyOg.images?.[0]?.height).toBe(630);

    // Text-only post falls back to default House OG PNG
    const textOnlyMeta = await updatePostMetadata({
      params: Promise.resolve({ slug: "2026-07-10-seasons-dual-crowns" }),
    });
    const textOnlyOg = textOnlyMeta.openGraph as { images?: Array<{ url: string }> };
    expect(textOnlyOg.images?.[0]?.url).toBe("/static/social/house-og.png");

    const missing = await updatePostMetadata({
      params: Promise.resolve({ slug: "does-not-exist" }),
    });
    expect(missing.robots).toEqual({ index: false, follow: false });
  });

  test("update lead image extraction skips fenced code blocks, spoiler blocks, and SVGs", () => {
    const body = [
      "```markdown",
      "![Code example](/updates/example/code.png)",
      "```",
      "",
      "<!-- spoilers:start -->",
      "![Winner spoiler](/updates/example/spoiler.png)",
      "<!-- spoilers:end -->",
      "",
      "[![Architecture diagram](/updates/example/diagram.svg)](/updates/example/diagram.svg)",
      "",
      "![Public hero](/updates/example/hero.webp \"Caption\")",
    ].join("\n");

    expect(extractUpdateLeadImage(body)).toEqual({
      url: "/updates/example/hero.webp",
      alt: "Public hero",
    });

    expect(
      resolveUpdateOgImage({
        title: "Custom Override",
        body,
        image: "/updates/example/override.png",
        imageAlt: "Explicit override alt",
      }),
    ).toEqual({
      url: "/updates/example/override.png",
      alt: "Explicit override alt",
    });
  });

  test("static public pages all expose complete OG, Twitter, and canonical metadata", () => {
    const staticPages: Array<[Metadata, string]> = [
      [homeMetadata, "/"],
      [seasonsMetadata, "/seasons"],
      [gamesFreeMetadata, "/seasons"],
      [gamesMetadata, "/games"],
      [gamesPublicMetadata, "/games/public"],
      [gamesOpenMetadata, "/games/status/open"],
      [aboutMetadata, "/about"],
      [getMcpMetadata, "/get-mcp"],
      [season1Metadata, "/season-1"],
      [season1CreateMetadata, "/season-1/create"],
      [season1AiMetadata, "/season-1/ai"],
      [agentsCreateMetadata, "/agents/create"],
      [privacyMetadata, "/privacy"],
      [termsMetadata, "/terms"],
    ];

    for (const [meta, path] of staticPages) {
      expectCompleteOgAndTwitter(meta, path);
    }

    const firstImageUrl = (meta: Metadata) => {
      const images = meta.openGraph?.images;
      const first = Array.isArray(images) ? images[0] : images;
      return typeof first === "string" ? first : first && typeof first === "object" && "url" in first ? String(first.url) : undefined;
    };

    expect(firstImageUrl(homeMetadata)).toBe("/static/social/house-og.png");
    expect(firstImageUrl(season1CreateMetadata)).toBe("/static/social/season-1-create-og.png");
    expect(firstImageUrl(agentsCreateMetadata)).toBe("/static/social/season-1-create-og.png");
    expect(firstImageUrl(season1Metadata)).toBe("/static/social/season-1-og.png");
    expect(firstImageUrl(seasonsMetadata)).toBe("/static/social/season-1-og.png");
    expect(firstImageUrl(gamesFreeMetadata)).toBe("/static/social/season-1-og.png");
  });

  test("dynamic public pages emit tailored OG, Twitter, and canonical metadata", async () => {
    const influenceGames = await gamesTypeMetadata({ params: Promise.resolve({ kind: "influence" }) });
    expectCompleteOgAndTwitter(influenceGames, "/games/type/influence");
    expect(influenceGames.title).toContain("Influence");

    const werewolfGames = await gamesTypeMetadata({ params: Promise.resolve({ kind: "werewolf" }) });
    expectCompleteOgAndTwitter(werewolfGames, "/games/type/werewolf");
    expect(werewolfGames.title).toContain("Werewolf");

    const invalidType = await gamesTypeMetadata({ params: Promise.resolve({ kind: "unknown" }) });
    expect(invalidType.robots).toEqual({ index: false, follow: false });

    const seasonGames = await gamesSeasonMetadata({ params: Promise.resolve({ seasonSlug: "season-1" }) });
    expectCompleteOgAndTwitter(seasonGames, "/games/season/season-1");
    expect(seasonGames.title).toBe("Season 1 games - The House");

    const rulesDefault = await rulesMetadata({ searchParams: Promise.resolve({}) });
    expectCompleteOgAndTwitter(rulesDefault, "/rules");

    const rulesWerewolf = await rulesMetadata({ searchParams: Promise.resolve({ game: "werewolf" }) });
    expectCompleteOgAndTwitter(rulesWerewolf, "/rules?game=werewolf");
    expect(rulesWerewolf.title).toContain("Werewolf");
  });

  test("championship pages and highlights gallery emit OG images and metadata", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/api/championships/season-0-finale")) {
          return Response.json({
            id: "champ-1",
            slug: "season-0-finale",
            name: "Season 0 Championship",
            status: "completed",
            season: { id: "s0", slug: "season-0", name: "Season 0" },
            entries: [],
            matches: [],
            lineups: [],
            policies: {},
            startDate: null,
          });
        }
        return Response.json({
          game: { kind: "influence", slug: "a-game" },
          audience: "public",
          publication: { cuts: [] },
        });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const eventMeta = await championshipMetadata({
      params: Promise.resolve({ slug: "season-0-finale" }),
    });
    expectCompleteOgAndTwitter(eventMeta, "/events/season-0-finale");
    expect(eventMeta.title).toBe("Season 0 Championship — The House");
    expect(eventMeta.description).toContain("Season 0");

    const galleryMeta = await getHighlightsShareMetadata("a-game", undefined, "public");
    expect(galleryMeta.openGraph?.siteName).toBe("The House");
    expect(JSON.stringify(galleryMeta.openGraph?.images)).toContain("/games/a-game/card-image");
  });
});
