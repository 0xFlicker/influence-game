import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HouseGameRoute } from "@/app/games/[slug]/house-route";
import { loadEmbedGame } from "@/lib/embed-game-loader";
import { loadFeaturedEmbedMatches } from "@/lib/embed-featured-loader";
import { getPlayerCardGame, getResultsCardMetadata } from "@/lib/server-player-card";
import { InfluenceAuthContext, type InfluenceAuthState } from "@/hooks/use-auth";
import GameViewerPage, { generateMetadata } from "./page";

const originalFetch = globalThis.fetch;
const originalWebBaseUrl = process.env.WEB_BASE_URL;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWebBaseUrl === undefined) {
    delete process.env.WEB_BASE_URL;
  } else {
    process.env.WEB_BASE_URL = originalWebBaseUrl;
  }
});

const anonymousAuth = {
  ready: true,
  authenticated: false,
  account: null,
} as InfluenceAuthState;

async function renderEntryPage(props: { params: Promise<{ slug: string }> }): Promise<string> {
  const pageElement = await GameViewerPage(props);
  let resolved: ReactNode = pageElement;
  if (isValidElement(pageElement) && pageElement.type === HouseGameRoute) {
    resolved = await HouseGameRoute(pageElement.props as Parameters<typeof HouseGameRoute>[0]);
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <InfluenceAuthContext.Provider value={anonymousAuth}>
      <QueryClientProvider client={client}>{resolved}</QueryClientProvider>
    </InfluenceAuthContext.Provider>,
  );
}

function mockGamePageApi(options: {
  slug?: string;
  gameKind?: "influence" | "werewolf" | "puzzler" | "future";
  gameStatus?: "completed" | "in_progress" | "waiting";
  visibility?: "public" | "unlisted";
  mediaStatus?: "ready" | "queued" | "not_requested" | "failed";
  previewTitle?: string;
  previewDescription?: string;
  missingGame?: boolean;
} = {}) {
  const slug = options.slug ?? "bright-fox-river";
  const gameKind = options.gameKind ?? "influence";
  const status = options.gameStatus ?? "completed";
  const visibility = options.visibility ?? "public";
  const title = gameKind === "werewolf" ? "Lanterns and Lies" : "Bright Fox River";
  const description = gameKind === "werewolf"
    ? "Six strangers gather while wolves wait in the fog."
    : "Four agents test how long a quiet promise lasts.";

  const card = {
    id: "game-1",
    slug,
    gameKind,
    status,
    visibility,
    title,
    description,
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
        preview: {
          title: options.previewTitle ?? (gameKind === "werewolf" ? title : "House Highlights"),
          description: options.previewDescription ?? (
            gameKind === "werewolf"
              ? description
              : "A completed Influence game, told through the House."
          ),
        },
        video: {
          url: "https://media.example.test/trailer.mp4",
          contentType: "video/mp4",
          width: 1920,
          height: 1080,
        },
        poster: {
          url: "https://media.example.test/poster.png",
          contentType: "image/png",
          altText: "The cast before the vote",
        },
        captions: {
          url: "https://media.example.test/captions.vtt",
          contentType: "text/vtt",
          language: "en",
          label: "English",
        },
        manifest: {
          url: "https://media.example.test/manifest.json",
          contentType: "application/json",
        },
      };

  const episode = {
    title,
    description,
    episodeNumber: 4,
    cast: [],
    coverUrl: null,
    status: "ready",
    locked: false,
    revision: 1,
    frameOrder: [],
  };

  const requests: string[] = [];
  process.env.WEB_BASE_URL = "https://thehouse.game";

  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    requests.push(`${url.pathname}${url.search}`);
    if (url.pathname === `/api/game-entries/${slug}/card`) {
      return options.missingGame ? new Response("Not found", { status: 404 }) : Response.json(card);
    }
    if (url.pathname === `/api/games/${slug}`) {
      return Response.json({
        id: "game-1",
        slug,
        status,
        visibility,
        currentRound: 5,
        maxRounds: 5,
        currentPhase: "COMPLETE",
        players: [],
        modelLabel: "Standard",
        createdAt: "2026-11-28T00:00:00.000Z",
        season: { id: "s1", name: "Season 1", slug: "season-1" },
        episode,
      });
    }
    if (url.pathname === `/api/games/${slug}/episode`) {
      return Response.json({ episode, frames: [], media });
    }
    if (url.pathname === `/api/werewolf/${slug}/lobby`) {
      return Response.json({
        id: "game-1",
        slug,
        status,
        visibility,
        started: true,
        playerCount: 6,
        players: [],
        modelLabel: "Standard",
        episode,
      });
    }
    if (url.pathname === `/api/games/${slug}/postgame/media`) {
      return Response.json(media);
    }
    throw new Error(`Unexpected game entry SSR request: ${url.pathname}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  return { slug, requests };
}

describe("canonical /games/[slug] watch page SSR and video SEO", () => {
  test.each(["puzzler", "future"] as const)("discards a stale %s card before SSR, social metadata or embeds", async gameKind => {
    const {slug, requests} = mockGamePageApi({ slug: "restricted", gameKind });
    const props = { params: Promise.resolve({ slug }) };
    const metadata = await generateMetadata(props);
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.openGraph).toBeUndefined();
    expect((await getResultsCardMetadata(slug)).openGraph).toBeUndefined();
    expect(await loadEmbedGame(slug)).toBeNull();
    expect(await loadFeaturedEmbedMatches({ requestedSlugs: [slug], gameFilter: "all", werewolfAudience: "mystery" }))
      .toEqual({ matches: [], status: "empty" });
    await expect(getPlayerCardGame(slug)).rejects.toMatchObject({status: 404});
    const html = await renderEntryPage(props);
    expect(html).not.toContain("Bright Fox River");
    expect(html).not.toContain("VideoObject");
    expect(requests.every(path => path.startsWith("/api/game-entries/restricted/card"))).toBe(true);
  });
  test("renders a completed public Influence game trailer in initial HTML with watch-first layout, VideoObject, and og:video", async () => {
    mockGamePageApi({ slug: "bright-fox-river", gameKind: "influence" });
    const props = { params: Promise.resolve({ slug: "bright-fox-river" }) };

    const metadata = await generateMetadata(props);
    expect(metadata.alternates?.canonical).toBe("/games/bright-fox-river");
    expect(metadata.robots).toEqual({
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-video-preview": -1,
    });
    expect(metadata.openGraph).toMatchObject({
      url: "/games/bright-fox-river",
      videos: [{
        url: "https://media.example.test/trailer.mp4",
        secureUrl: "https://media.example.test/trailer.mp4",
        type: "video/mp4",
        width: 1920,
        height: 1080,
      }],
    });
    expect(JSON.stringify(metadata.twitter)).toContain('"card":"player"');

    const html = await renderEntryPage(props);
    expect(html).toContain("<video");
    expect(html).toContain('controls=""');
    expect(html).toContain('crossorigin="anonymous"');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('poster="https://media.example.test/poster.png"');
    expect(html).toContain('src="https://media.example.test/trailer.mp4"');
    expect(html).toContain('src="https://media.example.test/captions.vtt"');
    expect(html).toContain("0:20");
    // Watch-first layout places the video stage above the main heading.
    expect(html.indexOf("<video")).toBeLessThan(html.indexOf("<h1"));
    expect(html).toContain('href="/games/bright-fox-river/replay"');
    expect(html).toContain('href="/games/bright-fox-river/results"');
    expect(html).toContain('href="/games/bright-fox-river/highlights"');
    expect(html).toContain("Share trailer");

    const jsonLdText = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    expect(jsonLdText).toBeTruthy();
    expect(JSON.parse(jsonLdText!)).toEqual({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: "Bright Fox River — Influence Trailer",
      description:
        "Watch the House Highlights trailer for Bright Fox River, an AI social strategy game of Influence at The House.",
      thumbnailUrl: ["https://media.example.test/poster.png"],
      uploadDate: "2026-11-29T12:34:56.000Z",
      duration: "PT20S",
      contentUrl: "https://media.example.test/trailer.mp4",
    });
  });

  test("renders a completed public Werewolf game trailer in initial HTML without duplicate headers or loading flicker", async () => {
    mockGamePageApi({ slug: "lanterns-and-lies", gameKind: "werewolf" });
    const props = { params: Promise.resolve({ slug: "lanterns-and-lies" }) };

    const metadata = await generateMetadata(props);
    expect(metadata.robots).toEqual({
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-video-preview": -1,
    });
    expect(metadata.openGraph?.videos).toHaveLength(1);

    const html = await renderEntryPage(props);
    expect(html).toContain("<video");
    expect(html).toContain('crossorigin="anonymous"');
    expect(html).toContain('src="https://media.example.test/trailer.mp4"');
    expect(html).not.toContain("Checking trailer availability");
    expect(html).not.toContain("postgame-trailer-title");
    expect(html.indexOf("<video")).toBeLessThan(html.indexOf("<h1"));
    expect(html).toContain("Lanterns and Lies");

    const jsonLdText = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    expect(jsonLdText).toBeTruthy();
    expect(JSON.parse(jsonLdText!)).toEqual({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: "Lanterns and Lies — Werewolf Trailer",
      description: "Six strangers gather while wolves wait in the fog.",
      thumbnailUrl: ["https://media.example.test/poster.png"],
      uploadDate: "2026-11-29T12:34:56.000Z",
      duration: "PT20S",
      contentUrl: "https://media.example.test/trailer.mp4",
    });
  });

  test("does not emit VideoObject or og:video for unlisted games even when a trailer is ready", async () => {
    const { requests } = mockGamePageApi({ slug: "private-dusk", visibility: "unlisted" });
    const props = { params: Promise.resolve({ slug: "private-dusk" }) };

    const metadata = await generateMetadata(props);
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.openGraph?.videos).toBeUndefined();
    expect(requests.some((r) => r.includes("/postgame/media"))).toBe(false);

    const html = await renderEntryPage(props);
    expect(html).not.toContain("application/ld+json");
    expect(html).toContain("<video");
  });

  test("omits VideoObject and cleanly shows artwork when a trailer is unpublished or unavailable", async () => {
    mockGamePageApi({ slug: "no-trailer-wolf", gameKind: "werewolf", mediaStatus: "not_requested" });
    const props = { params: Promise.resolve({ slug: "no-trailer-wolf" }) };

    const metadata = await generateMetadata(props);
    expect(metadata.openGraph?.videos).toBeUndefined();

    const html = await renderEntryPage(props);
    expect(html).not.toContain("<video");
    expect(html).not.toContain("application/ld+json");
    expect(html).not.toContain("Trailer not available yet");
  });

  test("omits VideoObject and media fetches for in-progress games", async () => {
    const { requests } = mockGamePageApi({ slug: "live-round-two", gameStatus: "in_progress" });
    const props = { params: Promise.resolve({ slug: "live-round-two" }) };

    const metadata = await generateMetadata(props);
    expect(metadata.openGraph?.videos).toBeUndefined();

    const html = await renderEntryPage(props);
    expect(html).not.toContain("<video");
    expect(html).not.toContain("application/ld+json");
    expect(requests.some((r) => r.includes("/postgame/media") || r.includes("/episode"))).toBe(false);
  });
});
