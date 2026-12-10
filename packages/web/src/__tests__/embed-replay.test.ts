import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import nextConfig from "../../next.config";

const require = createRequire(import.meta.url);
const { pathToRegexp } = require("next/dist/compiled/path-to-regexp") as {
  pathToRegexp: (path: string) => RegExp;
};
import {
  buildCanonicalReplayUrl,
  buildEmbedReadyMessage,
  buildEmbedReplayFrameAncestorsCsp,
  buildLegacyPlayerCardFrameAncestorsCsp,
  buildMcpEmbedFrameAncestorsCsp,
  isAllowedEmbedParentOrigin,
  isEmbedPlayableStatus,
  isEmbedVisibleGame,
  parseCutReplayTarget,
  parseEmbedConfigMessage,
  parseEmbedReplayParams,
  parseExtraEmbedOrigins,
  parseFeaturedSlugsParam,
} from "../lib/embed-contract";
import { loadFeaturedEmbedMatches } from "../lib/embed-featured-loader";
import { ServerApiError } from "../lib/server-api";

describe("embed replay query parsing", () => {
  test("parses defaults cleanly for Influence and Werewolf", () => {
    expect(parseEmbedReplayParams({}, "influence")).toEqual({
      audience: "public",
      cutId: undefined,
      startSequence: undefined,
      startCursor: undefined,
      startStep: undefined,
      theme: "dark",
      view: "default",
      chromeMode: "default",
      cutsMode: "auto",
      share: undefined,
    });
    expect(parseEmbedReplayParams({}, "werewolf")).toEqual({
      audience: "mystery",
      cutId: undefined,
      startSequence: undefined,
      startCursor: undefined,
      startStep: undefined,
      theme: "dark",
      view: "default",
      chromeMode: "default",
      cutsMode: "auto",
      share: undefined,
    });
  });

  test("parses deep-link step, sequence, cursor, cut, cue, theme, view, and cuts flags", () => {
    expect(
      parseEmbedReplayParams(
        {
          audience: "public",
          step: "288",
          cue: "game-1:288:tiebreak",
          cut: "cut-2",
          theme: "light",
          view: "compact",
          chrome: "minimal",
          cuts: "1",
          speed: "2",
          thinking: "1",
          muted: "1",
        },
        "influence",
      ),
    ).toMatchObject({
      audience: "public",
      startSequence: 288,
      cutId: "cut-2",
      theme: "light",
      view: "compact",
      chromeMode: "minimal",
      cutsMode: "open",
      share: {
        cue: "game-1:288:tiebreak",
        speed: 2,
        thinking: true,
        musicMuted: true,
      },
    });

    expect(
      parseEmbedReplayParams(
        {
          audience: "omniscient",
          cursor: "71",
          step: "1",
          cut: "592aaff3-3",
          theme: "light",
          cuts: "0",
        },
        "werewolf",
      ),
    ).toMatchObject({
      audience: "omniscient",
      startCursor: 71,
      startStep: 1,
      cutId: "592aaff3-3",
      theme: "light",
      cutsMode: "hidden",
    });

    // Werewolf accepts `step` alone as a cursor alias.
    expect(parseEmbedReplayParams({ step: "52" }, "werewolf")).toMatchObject({
      audience: "mystery",
      startCursor: 52,
      startStep: undefined,
    });
  });

  test("falls back cleanly on omitted or unknown theme/view hints and rejects invalid playback params", () => {
    expect(parseEmbedReplayParams({ theme: "sepia", view: "wide", chrome: "none" }, "influence")).toMatchObject({
      theme: "dark",
      view: "default",
      chromeMode: "default",
    });

    expect(() => parseEmbedReplayParams({ audience: "omniscient" }, "influence")).toThrow();
    expect(() => parseEmbedReplayParams({ cursor: "12" }, "influence")).toThrow();
    expect(() => parseEmbedReplayParams({ step: "-1" }, "influence")).toThrow();
    expect(() => parseEmbedReplayParams({ audience: "public" }, "werewolf")).toThrow();
    expect(() => parseEmbedReplayParams({ sequence: "10" }, "werewolf")).toThrow();
    expect(() => parseEmbedReplayParams({ cursor: "0" }, "werewolf")).toThrow();
    expect(() => parseEmbedReplayParams({ cut: "../bad/id" }, "influence")).toThrow();
    expect(() => parseEmbedReplayParams({ speed: "9" }, "werewolf")).toThrow();
  });
});

describe("House Cut target extraction and canonical URLs", () => {
  test("extracts canonical Influence and Werewolf coordinates from published cut replayHref", () => {
    expect(
      parseCutReplayTarget(
        "/games/neat-black-orb/replay/288?cue=2976f6c0%3A288%3Atiebreak",
        "influence",
      ),
    ).toEqual({ sequence: 288, cue: "2976f6c0:288:tiebreak" });

    expect(parseCutReplayTarget("/games/neat-black-orb/replay/1419", "influence")).toEqual({
      sequence: 1419,
    });

    expect(
      parseCutReplayTarget("/games/grim-amber-coal/replay?audience=mystery&cursor=71", "werewolf"),
    ).toEqual({ cursor: 71, audience: "mystery" });

    expect(parseCutReplayTarget(null, "influence")).toBeNull();
    expect(parseCutReplayTarget("/games/grim-amber-coal/replay?audience=mystery", "werewolf")).toBeNull();
  });

  test("builds canonical replay URLs for Watch on The House links", () => {
    expect(
      buildCanonicalReplayUrl("https://thehouse.game/", "neat-black-orb", "influence", {
        sequence: 288,
        cue: "id:288:tiebreak",
      }),
    ).toBe("https://thehouse.game/games/neat-black-orb/replay/288?cue=id%3A288%3Atiebreak");

    expect(
      buildCanonicalReplayUrl("https://thehouse.game", "grim-amber-coal", "werewolf", {
        audience: "mystery",
        cursor: 71,
      }),
    ).toBe("https://thehouse.game/games/grim-amber-coal/replay?audience=mystery&cursor=71");
  });
});

describe("embed framing origins, CSP, and postMessage validation", () => {
  test("sanitizes optional extra embed origins and builds exact frame-ancestors directives", () => {
    expect(buildEmbedReplayFrameAncestorsCsp()).toBe(
      "frame-ancestors 'self' https://www.flick.ing https://flick.ing http://localhost:3000 http://127.0.0.1:3000",
    );

    const extras = parseExtraEmbedOrigins(
      "https://preview.flick.ing, http://localhost:4173 http://evil.example https://*.wild.example https://bad.example/path https://ok.example;script-src *",
    );
    expect(extras).toEqual(["https://preview.flick.ing", "http://localhost:4173"]);

    expect(buildEmbedReplayFrameAncestorsCsp("https://preview.flick.ing")).toBe(
      "frame-ancestors 'self' https://www.flick.ing https://flick.ing http://localhost:3000 http://127.0.0.1:3000 https://preview.flick.ing",
    );
    expect(buildLegacyPlayerCardFrameAncestorsCsp()).toContain("https://*.x.com");
    expect(buildLegacyPlayerCardFrameAncestorsCsp()).toContain("https://www.flick.ing");
  });

  test("validates allowed parent origins and config/ready postMessage payloads", () => {
    expect(isAllowedEmbedParentOrigin("https://www.flick.ing")).toBe(true);
    expect(isAllowedEmbedParentOrigin("https://flick.ing")).toBe(true);
    expect(isAllowedEmbedParentOrigin("http://localhost:3000")).toBe(true);
    expect(isAllowedEmbedParentOrigin("http://127.0.0.1:3000")).toBe(true);
    expect(isAllowedEmbedParentOrigin("https://thehouse.game", "https://thehouse.game")).toBe(true);
    expect(isAllowedEmbedParentOrigin("https://preview.flick.ing", undefined, ["https://preview.flick.ing"])).toBe(true);

    expect(isAllowedEmbedParentOrigin("https://flick.ing.evil.com")).toBe(false);
    expect(isAllowedEmbedParentOrigin("https://evil.example")).toBe(false);
    expect(isAllowedEmbedParentOrigin("null")).toBe(false);

    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", theme: "light", muted: true })).toEqual({
      type: "thehouse:embed:config",
      theme: "light",
      muted: true,
    });
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", theme: "dark" })).toEqual({
      type: "thehouse:embed:config",
      theme: "dark",
    });
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", jump: { cutId: "cut-1" } })).toEqual({
      type: "thehouse:embed:config",
      jump: { cutId: "cut-1" },
    });
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", jump: { sequence: 12, cue: "g:12:vote" } })).toEqual({
      type: "thehouse:embed:config",
      jump: { sequence: 12, cue: "g:12:vote" },
    });
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", jump: {} })).toBeNull();
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", jump: { sequence: -1 } })).toBeNull();
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config" })).toBeNull();
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", theme: "neon" })).toBeNull();
    expect(parseEmbedConfigMessage({ type: "thehouse:embed:config", muted: "yes" })).toBeNull();
    expect(parseEmbedConfigMessage({ type: "other:event", theme: "light" })).toBeNull();

    expect(buildMcpEmbedFrameAncestorsCsp()).toBe("frame-ancestors *");
    expect(isEmbedVisibleGame("public")).toBe(true);
    expect(isEmbedVisibleGame("unlisted")).toBe(true);
    expect(isEmbedVisibleGame("private")).toBe(false);
    expect(isEmbedPlayableStatus("completed")).toBe(true);
    expect(isEmbedPlayableStatus("in_progress")).toBe(true);
    expect(isEmbedPlayableStatus("cancelled")).toBe(true);
    expect(isEmbedPlayableStatus("suspended")).toBe(true);
    expect(isEmbedPlayableStatus("waiting")).toBe(false);

    expect(
      buildEmbedReadyMessage({
        slug: "neat-black-orb",
        gameKind: "influence",
        title: "Neat Black Orb",
        canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay",
      }),
    ).toEqual({
      type: "thehouse:embed:ready",
      slug: "neat-black-orb",
      gameKind: "influence",
      title: "Neat Black Orb",
      canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay",
    });

    expect(parseFeaturedSlugsParam("neat-black-orb, ../bad, grim-amber-coal, neat-black-orb")).toEqual([
      "neat-black-orb",
      "grim-amber-coal",
    ]);
  });

  test("Next.js header rules protect all non-embed pages and allow framing only on /embed/*", async () => {
    const config = typeof nextConfig === "function" ? await nextConfig("phase-production-server", { defaultConfig: {} }) : nextConfig;
    const rules = (await config.headers?.()) ?? [];

    const resolveHeaders = (pathname: string) => {
      const merged: Record<string, string> = {};
      for (const rule of rules) {
        if (pathToRegexp(rule.source).test(pathname)) {
          for (const header of rule.headers) {
            merged[header.key.toLowerCase()] = header.value;
          }
        }
      }
      return merged;
    };

    for (const blocked of ["/", "/games/neat-black-orb", "/games/neat-black-orb/replay", "/admin", "/oauth/authorize", "/sign-in", "/agents/create"]) {
      const headers = resolveHeaders(blocked);
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    }

    for (const embedPath of ["/embed/games/neat-black-orb/replay", "/embed/featured"]) {
      const headers = resolveHeaders(embedPath);
      expect(headers["x-frame-options"]).toBeUndefined();
      expect(headers["x-robots-tag"]).toBe("noindex, nofollow");
      expect(headers["content-security-policy"]).toBe(
        "frame-ancestors 'self' https://www.flick.ing https://flick.ing http://localhost:3000 http://127.0.0.1:3000",
      );
    }

    for (const mcpPath of ["/embed/mcp", "/embed/mcp/featured", "/embed/mcp/games/neat-black-orb/replay"]) {
      const headers = resolveHeaders(mcpPath);
      expect(headers["x-frame-options"]).toBeUndefined();
      expect(headers["x-robots-tag"]).toBe("noindex, nofollow");
      expect(headers["content-security-policy"]).toBe("frame-ancestors *");
    }

    const legacyCard = resolveHeaders("/embed/games/dark-coral-horn");
    expect(legacyCard["x-frame-options"]).toBeUndefined();
    expect(legacyCard["x-robots-tag"]).toBe("noindex, nofollow");
    expect(legacyCard["content-security-policy"]).toContain("https://*.x.com");
  });
});

describe("featured showcase loader error and waking preservation", () => {
  test("preserves database_waking and transient failures instead of reporting an empty showcase", async () => {
    const wakingError = new ServerApiError(503, "Waking", "database_waking");
    const wakingResult = await loadFeaturedEmbedMatches(
      { requestedSlugs: [], gameFilter: "all", werewolfAudience: "mystery" },
      {
        fetchPublicCard: async () => null,
        fetchPublicCompletedByKind: async () => {
          throw wakingError;
        },
        fetchCutsForMatch: async () => null,
      },
    );
    expect(wakingResult).toEqual({ status: "waking", matches: [] });

    const timeoutResult = await loadFeaturedEmbedMatches(
      { requestedSlugs: ["neat-black-orb"], gameFilter: "all", werewolfAudience: "mystery" },
      {
        fetchPublicCard: async () => {
          throw new Error("The operation timed out");
        },
        fetchPublicCompletedByKind: async () => [],
        fetchCutsForMatch: async () => null,
      },
    );
    expect(timeoutResult).toEqual({ status: "error", matches: [] });

    const genuineEmptyResult = await loadFeaturedEmbedMatches(
      { requestedSlugs: ["missing-slug"], gameFilter: "all", werewolfAudience: "mystery" },
      {
        fetchPublicCard: async () => null,
        fetchPublicCompletedByKind: async () => [],
        fetchCutsForMatch: async () => null,
      },
    );
    expect(genuineEmptyResult).toEqual({ status: "empty", matches: [] });
  });

  test("default featured loader reads canonical S3-projected collections first and only falls back to DB-filtered status=completed when needed", async () => {
    const originalFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    const makeItem = (kind: "influence" | "werewolf", slug: string, status: "completed" | "waiting") => ({
      kind,
      game: {
        id: `id-${slug}`,
        slug,
        status,
        episode: { title: `Title ${slug}`, cast: [{ id: "p1", name: "Mira" }] },
      },
    });

    try {
      // Case 1: canonical page already contains >= 3 completed items -> never hits DB-filtered status=completed.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.includes("/api/public-games/page?kind=influence&collection=all&status=all&category=all&limit=20")) {
          return Response.json({
            items: [
              makeItem("influence", "open-lobby", "waiting"),
              makeItem("influence", "inf-1", "completed"),
              makeItem("influence", "inf-2", "completed"),
              makeItem("influence", "inf-3", "completed"),
            ],
            nextCursor: "cursor_more",
          });
        }
        if (url.includes("/cuts?")) {
          return Response.json({ publication: null });
        }
        throw new Error(`Unexpected fetch URL in Case 1: ${url}`);
      }) as typeof fetch;

      const fastPath = await loadFeaturedEmbedMatches({
        requestedSlugs: [],
        gameFilter: "influence",
        werewolfAudience: "mystery",
      });
      expect(fastPath.status).toBe("ready");
      expect(fastPath.matches.map((m) => m.game.slug)).toEqual(["inf-1", "inf-2", "inf-3"]);
      expect(requestedUrls.some((url) => url.includes("status=completed"))).toBe(false);

      // Case 2: canonical page has < 3 completed items and nextCursor === null -> still no DB fallback.
      requestedUrls.length = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.includes("/api/public-games/page?kind=werewolf&collection=all&status=all&category=all&limit=20")) {
          return Response.json({
            items: [makeItem("werewolf", "wolf-only-1", "completed")],
            nextCursor: null,
          });
        }
        if (url.includes("/cuts?")) {
          return Response.json({ publication: null });
        }
        throw new Error(`Unexpected fetch URL in Case 2: ${url}`);
      }) as typeof fetch;

      const terminalShort = await loadFeaturedEmbedMatches({
        requestedSlugs: [],
        gameFilter: "werewolf",
        werewolfAudience: "mystery",
      });
      expect(terminalShort.status).toBe("ready");
      expect(terminalShort.matches.map((m) => m.game.slug)).toEqual(["wolf-only-1"]);
      expect(requestedUrls.some((url) => url.includes("status=completed"))).toBe(false);

      // Case 3: canonical page has < 3 completed items AND nextCursor !== null -> falls back to status=completed.
      requestedUrls.length = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.includes("/api/public-games/page?kind=werewolf&collection=all&status=all&category=all&limit=20")) {
          return Response.json({
            items: [makeItem("werewolf", "wolf-1", "completed"), makeItem("werewolf", "wolf-wait", "waiting")],
            nextCursor: "page_two",
          });
        }
        if (url.includes("/api/public-games/page?kind=werewolf&status=completed&limit=3")) {
          return Response.json({
            items: [
              makeItem("werewolf", "wolf-1", "completed"),
              makeItem("werewolf", "wolf-2", "completed"),
              makeItem("werewolf", "wolf-3", "completed"),
            ],
            nextCursor: null,
          });
        }
        if (url.includes("/cuts?")) {
          return Response.json({ publication: null });
        }
        throw new Error(`Unexpected fetch URL in Case 3: ${url}`);
      }) as typeof fetch;

      const fallbackPath = await loadFeaturedEmbedMatches({
        requestedSlugs: [],
        gameFilter: "werewolf",
        werewolfAudience: "mystery",
      });
      expect(fallbackPath.status).toBe("ready");
      expect(fallbackPath.matches.map((m) => m.game.slug)).toEqual(["wolf-1", "wolf-2", "wolf-3"]);
      expect(requestedUrls.some((url) => url.includes("/api/public-games/page?kind=werewolf&status=completed&limit=3"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
