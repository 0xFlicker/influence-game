import { readFileSync } from "node:fs";
import { EXPLORER_APP_HTML, PLAYBACK_APP_HTML } from "@influence/mcp-apps";

export const INFLUENCE_MCP_APP_RESOURCE_URI = "ui://influence/app";
export const INFLUENCE_MCP_PLAYBACK_RESOURCE_URI = "ui://influence/playback";
export const INFLUENCE_MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_UI_EXTENSION_ID = "io.modelcontextprotocol/ui";

const DEFAULT_WEB_ORIGIN = "https://thehouse.game";
const DEFAULT_ASSET_ORIGINS = [
  "https://assets.thehouse.game",
  "https://assets-staging.thehouse.game",
] as const;

export type InfluenceMcpAppResourceUri =
  | typeof INFLUENCE_MCP_APP_RESOURCE_URI
  | typeof INFLUENCE_MCP_PLAYBACK_RESOURCE_URI;

export function isInfluenceMcpAppResourceUri(
  uri: string,
): uri is InfluenceMcpAppResourceUri {
  return (
    uri === INFLUENCE_MCP_APP_RESOURCE_URI
    || uri === INFLUENCE_MCP_PLAYBACK_RESOURCE_URI
  );
}

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveMcpAppWebOrigin(): string {
  return normalizeOrigin(process.env.WEB_BASE_URL) ?? DEFAULT_WEB_ORIGIN;
}

function expandLoopbackOriginAliases(origin: string): string[] {
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === "localhost") {
      const alt = new URL(origin);
      alt.hostname = "127.0.0.1";
      return [origin, alt.origin];
    }
    if (parsed.hostname === "127.0.0.1") {
      const alt = new URL(origin);
      alt.hostname = "localhost";
      return [origin, alt.origin];
    }
  } catch {
    // Fall through to single origin.
  }
  return [origin];
}

export function resolveMcpAppFrameOrigins(): string[] {
  return expandLoopbackOriginAliases(resolveMcpAppWebOrigin());
}

export function resolveMcpAppAssetOrigins(): string[] {
  const seen = new Set<string>();
  const origins: string[] = [];
  const candidates = [
    ...resolveMcpAppFrameOrigins(),
    ...DEFAULT_ASSET_ORIGINS,
    normalizeOrigin(process.env.HOUSE_PUBLIC_BASE_URL),
    normalizeOrigin(process.env.PUBLIC_ASSETS_BASE_URL),
    normalizeOrigin(process.env.ASSETS_BASE_URL),
    normalizeOrigin(process.env.POSTGAME_MEDIA_PUBLIC_BASE_URL),
  ];
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    origins.push(candidate);
  }
  return origins;
}

export interface InfluenceMcpAppResourceOptions {
  allowReplayFrame?: boolean;
}

export function createInfluenceMcpResourceMeta(
  uri: InfluenceMcpAppResourceUri,
  options: InfluenceMcpAppResourceOptions = {},
): Record<string, unknown> {
  if (uri === INFLUENCE_MCP_PLAYBACK_RESOURCE_URI) {
    return {
      ui: {
        prefersBorder: false,
        csp: {
          frameDomains: resolveMcpAppFrameOrigins(),
          resourceDomains: [],
          connectDomains: [],
        },
      },
    };
  }

  return {
    ui: {
      prefersBorder: true,
      csp: {
        frameDomains: options.allowReplayFrame ? resolveMcpAppFrameOrigins() : [],
        resourceDomains: resolveMcpAppAssetOrigins(),
        connectDomains: [],
      },
    },
  };
}

function loadAppHtml(uri: InfluenceMcpAppResourceUri): string {
  if (process.env.NODE_ENV !== "production") {
    const overridePath =
      uri === INFLUENCE_MCP_PLAYBACK_RESOURCE_URI
        ? process.env.HOUSE_MCP_PLAYBACK_HTML_PATH
        : process.env.HOUSE_MCP_APP_HTML_PATH;
    if (overridePath?.trim()) {
      return readFileSync(overridePath.trim(), "utf8");
    }
  }
  return uri === INFLUENCE_MCP_PLAYBACK_RESOURCE_URI
    ? PLAYBACK_APP_HTML
    : EXPLORER_APP_HTML;
}

export function createInfluenceMcpAppResource(
  options: InfluenceMcpAppResourceOptions = {},
) {
  return {
    uri: INFLUENCE_MCP_APP_RESOURCE_URI,
    name: "The House Explorer",
    mimeType: INFLUENCE_MCP_APP_MIME_TYPE,
    description:
      "Interactive House Explorer for games, round stat sheets, vote breakdowns, jury tallies, player profiles, standings, and owned agents.",
    _meta: createInfluenceMcpResourceMeta(INFLUENCE_MCP_APP_RESOURCE_URI, options),
  };
}

export function createInfluenceMcpPlaybackResource() {
  return {
    uri: INFLUENCE_MCP_PLAYBACK_RESOURCE_URI,
    name: "The House Replay",
    mimeType: INFLUENCE_MCP_APP_MIME_TYPE,
    description:
      "Embedded Influence and Werewolf match playback viewer with House Cuts and live theme sync.",
    _meta: createInfluenceMcpResourceMeta(INFLUENCE_MCP_PLAYBACK_RESOURCE_URI),
  };
}

export function createInfluenceMcpAppResources() {
  return [
    createInfluenceMcpAppResource({ allowReplayFrame: true }),
    createInfluenceMcpPlaybackResource(),
  ];
}

function injectWebOriginMeta(html: string, webOrigin: string): string {
  const escaped = webOrigin.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return html.replace("</head>", `<meta name="house-web-origin" content="${escaped}">\n</head>`);
}

export function createInfluenceMcpAppResourceContent(
  uri: InfluenceMcpAppResourceUri = INFLUENCE_MCP_APP_RESOURCE_URI,
  options: InfluenceMcpAppResourceOptions = {},
): {
  uri: string;
  mimeType: string;
  text: string;
  _meta: Record<string, unknown>;
} {
  return {
    uri,
    mimeType: INFLUENCE_MCP_APP_MIME_TYPE,
    text: injectWebOriginMeta(loadAppHtml(uri), resolveMcpAppWebOrigin()),
    _meta: createInfluenceMcpResourceMeta(uri, options),
  };
}

/**
 * Tool `_meta` for `list_games`: renders the House Explorer inline or as an
 * `aux_pane` / `global` entrypoint launched with `{}`.
 */
export function createInfluenceMcpExplorerEntrypointToolMeta(): Record<string, unknown> {
  return {
    ui: {
      resourceUri: INFLUENCE_MCP_APP_RESOURCE_URI,
    },
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "House Explorer" },
        { type: "global", title: "The House" },
      ],
    },
  };
}

/**
 * Tool `_meta` for Explorer read tools that render focused inline cards/stat
 * sheets in chat with in-place cross-navigation.
 */
export function createInfluenceMcpExplorerInlineToolMeta(): Record<string, unknown> {
  return {
    ui: {
      resourceUri: INFLUENCE_MCP_APP_RESOURCE_URI,
    },
  };
}

/**
 * Tool `_meta` for `watch_game_replay`: renders the dedicated Playback Viewer
 * and exposes a `House Replay` side-pane (`aux_pane`) entrypoint.
 */
export function createInfluenceMcpPlaybackToolMeta(): Record<string, unknown> {
  return {
    ui: {
      resourceUri: INFLUENCE_MCP_PLAYBACK_RESOURCE_URI,
    },
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "House Replay" },
      ],
    },
  };
}
