import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import {
  CompletedGameEntry,
  postgameMediaStateCopy,
  SeasonReceiptSummary,
} from "../app/games/[slug]/components/completed-game-entry";
import {
  resolveApiUrl,
  type GameDetail,
  setApiBase,
  type PublicPostgameMediaResponse,
} from "../lib/api";
import { generateMetadata } from "../app/(site)/games/[slug]/(entry)/page";
import { HouseGameRoute } from "../app/games/[slug]/house-route";
import { HouseGameEntry } from "../components/games/house-game-entry";

const gameId = "edge-smoke-dusk";

function readyMedia(): Extract<PublicPostgameMediaResponse, { status: "ready" }> {
  return {
    schemaVersion: 1,
    mediaType: "house_highlights_trailer",
    status: "ready",
    renderVersion: 3,
    durationSeconds: 19.8,
    publishedAt: "2026-11-29T12:34:56.000Z",
    preview: {
      title: "House Highlights",
      description: "A completed Influence game, told through the House.",
    },
    video: {
      url: "https://media.example.test/postgame/v3/trailer.mp4",
      contentType: "video/mp4",
      width: 1920,
      height: 1080,
    },
    poster: {
      url: "https://media.example.test/postgame/v3/poster.jpg",
      contentType: "image/jpeg",
      altText: "House Highlights cast roster",
    },
    captions: {
      url: "https://media.example.test/postgame/v3/captions.vtt",
      contentType: "text/vtt",
      language: "en",
      label: "English",
    },
    manifest: {
      url: "https://media.example.test/postgame/v3/metadata.json",
      contentType: "application/json",
    },
  };
}

describe("CompletedGameEntry", () => {
  it("renders a ready native player without autoplay and with captions", () => {
    const html = renderToString(
      <CompletedGameEntry gameId={gameId} hasReplay initialMedia={readyMedia()} />,
    );

    expect(html).toContain("House Highlights");
    expect(html).toContain('controls=""');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('crossorigin="anonymous"');
    expect(html).toContain('playsInline=""');
    expect(html).toContain('poster="https://media.example.test/postgame/v3/poster.jpg"');
    expect(html).toContain('src="https://media.example.test/postgame/v3/trailer.mp4"');
    expect(html).toContain('src="https://media.example.test/postgame/v3/captions.vtt"');
    expect(html).toContain('kind="captions"');
    expect(html).not.toContain("autoplay");
    expect(html).not.toContain("Winner");
    expect(html).not.toContain("Final Vote");
    expect(html).toContain("text-xs tracking-[0.18em] text-white/35\">Completed game");
    expect(html).toContain(gameId);
    expect(html).not.toContain("text-xs uppercase tracking-[0.18em] text-white/35\">Completed game");
    expect(html).toContain("Share trailer");
    expect(html).toContain("focus-visible:outline");
    expect(html).toContain(`/games/${gameId}/highlights`);
    expect(html).toContain(`/games/${gameId}/replay`);
    expect(html).toContain(`/games/${gameId}/results`);
  });

  it("keeps season points and receipts off the spoiler-safe completed-game entry", () => {
    const html = renderToString(
      <CompletedGameEntry
        gameId={gameId}
        hasReplay
        initialMedia={{ schemaVersion: 1, mediaType: "house_highlights_trailer", status: "not_requested" }}
      />,
    );
    expect(html).not.toContain("Championship point receipts");
    expect(html).not.toContain("Place 1 of 8");
    expect(html).not.toContain("points awarded");
    expect(html).not.toContain("112");
    expect(html).not.toContain("sigma");
    expect(html).not.toContain("opponentRatings");
    expect(html).not.toContain("recalibr");
  });

  it("links championship receipt owner copy only from a safe public identity", () => {
    const baseReceipt = {
      gameId,
      gameSlug: gameId,
      agentId: "agent-atlas",
      agentName: "Atlas",
      ownerName: "Architect",
      lobbySize: 8,
      placement: 1,
      basePoints: 100,
      fieldBonus: 12,
      totalPoints: 112,
      eligibilityStatus: "eligible" as const,
      eligibilityReason: null,
      accountRatingDelta: 16,
      earnedAt: "2026-07-16T00:00:00.000Z",
      seasonTotalPoints: 224,
    };
    const linked = renderToString(
      <SeasonReceiptSummary receipts={[{
        ...baseReceipt,
        owner: {
          publicId: "4b104ba0-285b-4268-a291-39dc637173d8",
          handle: "architect",
          displayName: "Architect",
        },
      }]} />,
    );
    expect(linked).toContain('href="/profile/architect"');
    expect(linked).toContain("Architect:");
    expect(linked).toContain("Atlas");

    const legacy = renderToString(
      <SeasonReceiptSummary receipts={[baseReceipt]} />,
    );
    expect(legacy).toContain("Architect");
    expect(legacy).not.toContain('href="/profile/');
  });

  for (const [status, expected] of [
    ["not_requested", "Trailer not available yet"],
    ["waiting_inputs", "Trailer not available yet"],
    ["waiting_music", "Trailer not available yet"],
    ["queued", "Trailer in preparation"],
    ["rendering", "Trailer in preparation"],
    ["failed", "Trailer unavailable"],
  ] as const) {
    it(`maps ${status} to a public trailer state without diagnostics`, () => {
      const html = renderToString(
        <CompletedGameEntry
          gameId={gameId}
          hasReplay
          initialMedia={{ schemaVersion: 1, mediaType: "house_highlights_trailer", status }}
        />,
      );

      expect(postgameMediaStateCopy(status).title).toBe(expected);
      expect(html).toContain(expected);
      expect(html).toContain("House Highlights");
      expect(html).toContain("Watch Replay");
      expect(html).toContain("See Results");
      expect(html).not.toContain("retry");
      expect(html).not.toContain("diagnostic");
    });
  }

  it("loads social metadata without replay history and fails safely when the game disappears", async () => {
    const originalFetch = globalThis.fetch, originalBase = process.env.WEB_BASE_URL;
    process.env.WEB_BASE_URL = "https://thehouse.game";
    const calls:string[] = [];
    globalThis.fetch = (async (url:Parameters<typeof fetch>[0]) => {
      calls.push(String(url));
      return Response.json({id:"wolf-game",slug:"wolf-game",gameKind:"werewolf",status:"completed",visibility:"unlisted",title:"Lanterns and Lies",description:"Six strangers gather.",coverUrl:"/cover.webp"});
    }) as typeof fetch;
    try {
      const metadata = await generateMetadata({params:Promise.resolve({slug:"wolf-game"})});
      expect(metadata.title).toBe("Lanterns and Lies — Werewolf · The House");
      expect(metadata.description).toBe("Meet the cast of a Werewolf game at The House.");
      expect(metadata.openGraph?.images).toEqual([{url:"https://thehouse.game/games/wolf-game/card-image",width:1200,height:630,alt:"Lanterns and Lies — Werewolf at The House"}]);
      expect(JSON.stringify(metadata.twitter)).toContain('"card":"player"');
      expect(calls).toHaveLength(1);expect(calls[0]).toEndWith("/api/game-entries/wolf-game/card?view=metadata");
      globalThis.fetch = (async () => new Response("Unavailable",{status:404})) as unknown as typeof fetch;
      const unavailable = await generateMetadata({params:Promise.resolve({slug:"missing"})});
      expect(JSON.stringify(unavailable.twitter)).not.toContain('"card":"player"');
      expect(unavailable.robots).toEqual({index:false,follow:false});
    } finally {globalThis.fetch=originalFetch;if(originalBase===undefined)delete process.env.WEB_BASE_URL;else process.env.WEB_BASE_URL=originalBase;}
  });

  it("server-loads the completed game and its episode preview for immediate SSR trailer rendering", async () => {
    const originalApiBackendUrl = process.env.API_BACKEND_URL;
    const originalApiBase = resolveApiUrl("/").replace(/\/$/, "");
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    process.env.API_BACKEND_URL = "http://api:3001";
    setApiBase("http://web:3000");
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      requestedUrls.push(String(url));
      if (String(url).includes("/api/game-entries/")) {
        return Response.json({
          id: "game-id",
          slug: gameId,
          gameKind: "influence",
          status: "completed",
          visibility: "public",
          title: "Edge Smoke Dusk",
          description: "A completed game.",
          coverUrl: null,
        });
      }
      if (String(url).endsWith(`/api/games/${gameId}`)) {
        return new Response(JSON.stringify({
          id: "game-id",
          slug: gameId,
          status: "completed",
          currentRound: 4,
          maxRounds: 8,
          currentPhase: "COMPLETE",
          players: [],
          modelLabel: "OpenAI gpt-5-mini · Adaptive",
          visibility: "public",
          createdAt: "2026-07-09T00:00:00.000Z",
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (String(url).endsWith(`/api/games/${gameId}/episode`)) {
        return Response.json({
          episode: {
            title: "Edge Smoke Dusk",
            description: "Four strangers. One chair.",
            episodeNumber: 7,
            cast: [],
            coverUrl: null,
            status: "ready",
            locked: false,
            revision: 1,
            frameOrder: [],
          },
          frames: [],
          media: readyMedia(),
        });
      }
      return new Response(JSON.stringify(readyMedia()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const page = await HouseGameRoute({ slug: gameId, mode: "entry" });
      const viewer = findElementByType(page, HouseGameEntry);

      expect(requestedUrls).toEqual([
        `http://api:3001/api/game-entries/${gameId}/card?view=metadata`,
        `http://api:3001/api/games/${gameId}`,
        `http://api:3001/api/games/${gameId}/episode`,
      ]);
      expect(viewer?.props.initialGame?.slug).toBe(gameId);
      expect(viewer?.props.initialPreview?.media.status).toBe("ready");
    } finally {
      if (originalApiBackendUrl === undefined) {
        delete process.env.API_BACKEND_URL;
      } else {
        process.env.API_BACKEND_URL = originalApiBackendUrl;
      }
      setApiBase(originalApiBase);
      globalThis.fetch = originalFetch;
    }
  });

  it("does not server-fetch media for games that are still in progress", async () => {
    const originalApiBackendUrl = process.env.API_BACKEND_URL;
    const originalApiBase = resolveApiUrl("/").replace(/\/$/, "");
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    process.env.API_BACKEND_URL = "http://api:3001";
    setApiBase("http://web:3000");
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      requestedUrls.push(String(url));
      if (String(url).includes("/api/game-entries/")) return Response.json({id:"game-id",slug:gameId,gameKind:"influence"});
      return new Response(JSON.stringify({
        id: "game-id",
        slug: gameId,
        status: "in_progress",
        currentRound: 2,
        maxRounds: 8,
        currentPhase: "VOTE",
        players: [],
        modelLabel: "OpenAI gpt-5-mini · Adaptive",
        visibility: "public",
        createdAt: "2026-07-09T00:00:00.000Z",
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;

    try {
      await HouseGameRoute({ slug: gameId, mode:"entry" });
      expect(requestedUrls).toEqual([`http://api:3001/api/game-entries/${gameId}/card?view=metadata`, `http://api:3001/api/games/${gameId}`]);
    } finally {
      if (originalApiBackendUrl === undefined) {
        delete process.env.API_BACKEND_URL;
      } else {
        process.env.API_BACKEND_URL = originalApiBackendUrl;
      }
      setApiBase(originalApiBase);
      globalThis.fetch = originalFetch;
    }
  });
});

function findElementByType(
  node: ReactNode,
  type: ReactElement["type"],
): ReactElement<{
  children?: ReactNode;
  initialPostgameMedia?: PublicPostgameMediaResponse;
  initialPreview?: { media: PublicPostgameMediaResponse };
  initialGame?: GameDetail;
}> | null {
  if (!isValidElement<{
    children?: ReactNode;
    initialPostgameMedia?: PublicPostgameMediaResponse;
    initialPreview?: { media: PublicPostgameMediaResponse };
    initialGame?: GameDetail;
  }>(node)) return null;
  if (node.type === type) return node;

  const children = node.props.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const result = findElementByType(child, type);
      if (result) return result;
    }
    return null;
  }
  return findElementByType(children, type);
}
