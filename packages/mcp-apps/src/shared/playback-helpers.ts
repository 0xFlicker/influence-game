import { asArray, asRecord, asString } from "./data-helpers.js";

export interface PlaybackCutItem {
  id: string;
  title: string;
  angle?: string;
}

export interface PlaybackRecentGame {
  slug: string;
  title: string;
  gameKind: "influence" | "werewolf";
  status: string;
}

export interface PlaybackPayload {
  mode: "game" | "featured" | "unavailable";
  webOrigin: string;
  embedUrl: string;
  canonicalUrl: string;
  message?: string;
  game?: {
    id: string;
    slug: string;
    title: string;
    gameKind: "influence" | "werewolf";
    status: string;
    visibility: string;
  };
  audience?: string;
  activeCutId?: string;
  cuts: PlaybackCutItem[];
  recentGames: PlaybackRecentGame[];
}

export function parsePlaybackPayload(structured: unknown): PlaybackPayload | null {
  const rec = asRecord(structured);
  if (!rec) return null;

  const mode = rec.mode === "game" || rec.mode === "featured" || rec.mode === "unavailable"
    ? rec.mode
    : null;
  if (!mode) return null;

  const webOrigin = asString(rec.webOrigin) ?? "https://thehouse.game";
  const embedUrl = asString(rec.embedUrl) ?? `${webOrigin}/embed/mcp/featured`;
  const canonicalUrl = asString(rec.canonicalUrl) ?? `${webOrigin}/games`;

  const gameRec = asRecord(rec.game);
  const game = gameRec && asString(gameRec.slug)
    ? {
        id: asString(gameRec.id) ?? asString(gameRec.slug) ?? "",
        slug: asString(gameRec.slug) ?? "",
        title: asString(gameRec.title) ?? asString(gameRec.slug) ?? "House Match",
        gameKind: (gameRec.gameKind === "werewolf" ? "werewolf" : "influence") as "influence" | "werewolf",
        status: asString(gameRec.status) ?? "completed",
        visibility: asString(gameRec.visibility) ?? "public",
      }
    : undefined;

  const cuts: PlaybackCutItem[] = asArray(rec.cuts)
    .map((item): PlaybackCutItem | null => {
      const cutRec = asRecord(item);
      const id = asString(cutRec?.id);
      const title = asString(cutRec?.title);
      if (!id || !title) return null;
      const angle = asString(cutRec?.angle);
      return { id, title, ...(angle !== undefined ? { angle } : {}) };
    })
    .filter((item): item is PlaybackCutItem => item !== null);

  const recentGames: PlaybackRecentGame[] = asArray(rec.recentGames)
    .map(item => {
      const g = asRecord(item);
      const slug = asString(g?.slug);
      if (!slug) return null;
      return {
        slug,
        title: asString(g?.title) ?? slug,
        gameKind: (g?.gameKind === "werewolf" ? "werewolf" : "influence") as "influence" | "werewolf",
        status: asString(g?.status) ?? "completed",
      };
    })
    .filter((item): item is PlaybackRecentGame => item !== null);

  return {
    mode,
    webOrigin,
    embedUrl,
    canonicalUrl,
    message: asString(rec.message),
    game,
    audience: asString(rec.audience),
    activeCutId: asString(rec.activeCutId),
    cuts,
    recentGames,
  };
}

export function withThemeParam(
  rawUrl: string,
  theme: "light" | "dark",
  options?: { minimalChrome?: boolean },
): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has("theme")) {
      parsed.searchParams.set("theme", theme);
    }
    if (options?.minimalChrome && !parsed.searchParams.has("chrome")) {
      parsed.searchParams.set("chrome", "minimal");
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function isFrameOriginDenied(
  webOrigin: string,
  allowedFrames: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(allowedFrames)) return false;
  const normalize = (value: string) => {
    try {
      return new URL(value).origin;
    } catch {
      return value.replace(/\/+$/, "");
    }
  };
  const expectedOrigin = normalize(webOrigin);
  return !allowedFrames.some(domain => typeof domain === "string" && normalize(domain) === expectedOrigin);
}
