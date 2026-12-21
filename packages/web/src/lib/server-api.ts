import { operationalError, REQUEST_ID_HEADER, safeMethod, uuid } from "@influence/engine/operational-errors";
import { diagnosticEndpoint } from "./diagnostic-endpoint";
import { cache } from "react";
import { gamePathSegment } from "./game-links";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import { getPublicRuntimeConfig } from "./server-runtime-config";
import type {
  EpisodePreview,
  GameDetail,
  GameSummary,
  GameWatchReplayFrame,
  HouseHighlightsResponse,
  PublicPlayerProfileEnvelope,
  PublicPlayerHistoryPage,
  PublicAgentProfileEnvelope,
  PublicHomepageScenesSnapshot,
  PublicPostgameMediaResponse,
  PublicPostgameTrailerIndexResponse,
  PublicSeasonBundle,
  SeasonIdentity,
  TranscriptEntry,
} from "./api";

import type { GameEntryIdentity } from "./game-entry";
import type { PlayerCardGame, PlayerCardMetadataGame } from "./player-card";
import type { WerewolfLobbyData } from "./werewolf-api";
import { apiErrorMessage, readApiErrorBody } from "./api-error-message";

// Social cards, embeds and SSR game dispatch only support the ordinary two games.
function ordinaryGameCard<T extends PlayerCardMetadataGame>(card: T): T {
  if (!isOrdinaryGameKind(card.gameKind)) throw new ServerApiError(404, "Game not found");
  return card;
}

export function fetchServerGameCard(key: string, signal?: AbortSignal): Promise<PlayerCardGame> {
  return serverApiFetch<PlayerCardGame>(`/api/game-entries/${gamePathSegment(key)}/card`,
    { cache: "no-store", signal }).then(ordinaryGameCard);
}

export function fetchServerGameMetadata(key: string, signal?: AbortSignal): Promise<PlayerCardMetadataGame> {
  return serverApiFetch<PlayerCardMetadataGame>(`/api/game-entries/${gamePathSegment(key)}/card?view=metadata`,
    { cache: "no-store", signal }).then(ordinaryGameCard);
}

export const getServerGameMetadata = cache((key: string) =>
  fetchServerGameMetadata(key, AbortSignal.timeout(1500)));

export async function getServerGameEntry(key: string): Promise<GameEntryIdentity> {
  const { id, slug, gameKind, visibility } = await getServerGameMetadata(key);
  return { id, slug, gameKind, visibility };
}

export function getServerWerewolfLobby(key: string, options?: RequestInit): Promise<WerewolfLobbyData> {
  return serverApiFetch(`/api/werewolf/${gamePathSegment(key)}/lobby`, { cache: "no-store", ...options });
}

/** Anonymous, uncached preview; the full browser remains the source for filtering. */
export async function getServerRecentGames(): Promise<GameSummary[]> {
  const games = await serverApiFetch<GameSummary[]>("/api/public-games/preview?limit=6", { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(1500) });
  return games.filter(game => !("gameKind" in game) || game.gameKind === "influence");
}

/**
 * S3-backed environment-specific homepage broadcast scenes for instant SSR
 * (0 DB queries on cache hit; bounded timeout so cold miss never stalls TTFB;
 * uses no-store so game hides immediately take effect without stale Next cache).
 */
export async function getServerHomepageScenes(
  timeoutMs = 1_500,
): Promise<PublicHomepageScenesSnapshot | null> {
  try {
    return await serverApiFetch<PublicHomepageScenesSnapshot>("/api/homepage/scenes", {
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
}

export interface ServerPublicGamesOverviewSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasons: SeasonIdentity[];
  pages: Record<string, unknown>;
}

/**
 * S3-backed public season bundle for instant SSR (zero DB queries on cache hit).
 * Uses a bounded timeout so an empty cache + cold Aurora never stalls TTFB;
 * returning `null` hands off cleanly to the client cold-start UI.
 */
export async function getServerPublicSeasonBundle(
  seasonSlug?: string | null,
  timeoutMs = 2_500,
): Promise<PublicSeasonBundle | null> {
  const query = seasonSlug ? `?season=${encodeURIComponent(seasonSlug)}` : "";
  try {
    return await serverApiFetch<PublicSeasonBundle>(
      `/api/seasons/bundle${query}`,
      {
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch {
    return null;
  }
}

export async function getServerPublicSeasonsSnapshot(
  timeoutMs = 2_500,
): Promise<SeasonIdentity[] | undefined> {
  try {
    const response = await serverApiFetch<{ schemaVersion: 1; seasons: SeasonIdentity[] }>(
      "/api/seasons",
      {
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    return response.seasons;
  } catch {
    return undefined;
  }
}

export async function getServerPublicGamesOverview(
  timeoutMs = 2_500,
): Promise<ServerPublicGamesOverviewSnapshot | null> {
  try {
    return await serverApiFetch<ServerPublicGamesOverviewSnapshot>(
      "/api/public-games/overview",
      {
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch {
    return null;
  }
}

/**
 * Default SSR fetch budget: covers typical 12-20s Aurora Serverless v2 cold
 * wakes while staying safely inside CloudFront's 30s webOrigin readTimeout.
 */
const DEFAULT_SERVER_API_TIMEOUT_MS = 25_000;

export class ServerApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly retryable?: boolean,
  ) {
    super(message);
    this.name = "ServerApiError";
  }
}

export function isServerDatabaseWakingError(error: unknown): boolean {
  return (
    error instanceof ServerApiError
    && error.status === 503
    && error.code === "database_waking"
  );
}

export function resolveServerApiUrl(pathOrUrl: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathOrUrl)) {
    return pathOrUrl;
  }

  if (pathOrUrl.startsWith("/")) {
    const configured =
      process.env.API_BACKEND_URL?.trim()
      || getPublicRuntimeConfig().API_URL
      || "http://127.0.0.1:3000";
    return `${configured.replace(/\/$/, "")}${pathOrUrl}`;
  }

  return pathOrUrl;
}

export function getServerApiEdgeHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const edgeSecret = env.HOUSE_EDGE_SECRET?.trim();
  return edgeSecret ? { "X-House-Edge-Secret": edgeSecret } : {};
}

export async function serverApiFetch<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  const isFormData = options?.body instanceof FormData;
  const callerHeaders: Record<string, string> = {};
  if (options?.headers) {
    const normalized = new Headers(options.headers);
    normalized.forEach((value, key) => {
      callerHeaders[key] = value;
    });
  }
  const headers: Record<string, string> = {
    ...(isFormData ? {} : { "Content-Type": "application/json" }),
    Accept: "application/json",
    "User-Agent": "HouseWebSSR/1.0",
    ...getServerApiEdgeHeaders(),
    ...callerHeaders,
  };
  const timeout = timeoutSignal(options?.signal);
  let response: Response | undefined;
  try {
    const res = response = await fetch(resolveServerApiUrl(path), {
      ...options,
      headers,
      signal: timeout.signal,
    });
    if (!res.ok) {
      const text = await readApiErrorBody(res, true);
      let code: string | undefined;
      let retryable: boolean | undefined;
      try {
        const parsed = JSON.parse(text) as { code?: unknown; retryable?: unknown } | null;
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.code === "string") code = parsed.code;
          if (typeof parsed.retryable === "boolean") retryable = parsed.retryable;
        }
      } catch {
        // Non-JSON error body
      }
      throw new ServerApiError(
        res.status,
        apiErrorMessage(res.status, text, res.headers.get("content-type")),
        code,
        retryable,
      );
    }
    return await res.json() as T;
  } catch (error) {
    const status = response?.status ?? 0;
    if ((!status || status >= 500 || response?.ok) && !options?.signal?.aborted) {
      const code = timeout.signal.aborted ? "server_api_timeout"
        : !status ? "server_api_transport" : response?.ok ? "server_api_decode" : "server_api_http";
      console.warn("[server-request-error]", operationalError("web-server", code, "The web server could not complete an API read.", error, {
        route: diagnosticEndpoint(path), status, method: safeMethod(options?.method ?? "GET"),
        request_id: uuid(response?.headers.get(REQUEST_ID_HEADER)),
      }));
    }
    throw error;
  } finally {
    timeout.cancel();
  }
}

function timeoutSignal(
  existingSignal: AbortSignal | null | undefined,
): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_SERVER_API_TIMEOUT_MS);

  if (existingSignal?.aborted) {
    controller.abort();
  }

  const abortFromExisting = () => controller.abort();
  existingSignal?.addEventListener("abort", abortFromExisting, { once: true });

  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timeoutId);
      existingSignal?.removeEventListener("abort", abortFromExisting);
    },
  };
}

export function getServerGame(
  gameIdOrSlug: string,
  options?: RequestInit,
): Promise<GameDetail> {
  return serverApiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}`,
    { cache: "no-store", ...options },
  );
}

export function getServerGameTranscript(
  gameIdOrSlug: string,
  options?: RequestInit,
): Promise<TranscriptEntry[]> {
  return serverApiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/transcript`,
    { cache: "no-store", ...options },
  );
}

export function getServerGameReplayWatchFrames(
  gameIdOrSlug: string,
  options?: RequestInit,
): Promise<GameWatchReplayFrame[]> {
  return serverApiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/replay-watch-frames`,
    { cache: "no-store", ...options },
  );
}

export function getServerPostgameHighlights(
  gameIdOrSlug: string,
  options?: RequestInit,
): Promise<HouseHighlightsResponse> {
  return serverApiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/postgame/highlights`,
    options,
  );
}

export function getServerPostgameMedia(
  gameIdOrSlug: string,
  options?: RequestInit,
): Promise<PublicPostgameMediaResponse> {
  return serverApiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/postgame/media`,
    options,
  );
}

/** Request-scoped deduplicated S3-backed postgame media read shared across generateMetadata and SSR page rendering. */
export const getServerPostgameMediaCached = cache((gameIdOrSlug: string) =>
  getServerPostgameMedia(gameIdOrSlug, {
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(1500),
  }));

export function getServerEpisodePreview(
  gameIdOrSlug: string,
  options?: RequestInit,
): Promise<EpisodePreview> {
  return serverApiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/episode`,
    { cache: "no-store", credentials: "omit", ...options },
  );
}

export function getServerPublicPostgameTrailers(): Promise<PublicPostgameTrailerIndexResponse> {
  return serverApiFetch("/api/postgame/trailers", {
    cache: "no-store",
    credentials: "omit",
  });
}

export function getServerPublicPlayerProfile(
  identifier: string,
  gameKind: "all" | "influence" | "werewolf" = "all",
): Promise<PublicPlayerProfileEnvelope> {
  return serverApiFetch(
    `/api/players/${encodeURIComponent(identifier)}?game=${gameKind}`,
    { cache: "no-store" },
  );
}

export function getServerPublicPlayerHistory(
  identifier: string,
  gameKind: "all" | "influence" | "werewolf",
  cursor?: string,
): Promise<PublicPlayerHistoryPage> {
  const query = new URLSearchParams({ game: gameKind });
  if (cursor) query.set("cursor", cursor);
  return serverApiFetch(`/api/players/${encodeURIComponent(identifier)}/history?${query}`, { cache: "no-store" });
}

export async function getServerHouseCuts(slug: string, audience?: string): Promise<HouseCutsResponse> {
  const cuts = await serverApiFetch<HouseCutsResponse>(`/api/games/${gamePathSegment(slug)}/cuts${audience ? `?audience=${encodeURIComponent(audience)}` : ""}`, { cache: "no-store" });
  if (!isOrdinaryGameKind(cuts.game.kind)) throw new ServerApiError(404, "Game not found");
  return cuts;
}

export function getServerPublicAgentProfile(id: string, gameKind: "all" | "influence" | "werewolf" = "all"): Promise<PublicAgentProfileEnvelope> {
  return serverApiFetch(`/api/public/agents/${encodeURIComponent(id)}?game=${gameKind}`, { cache: "no-store" });
}

export function getServerPublicAgentCard(id: string): Promise<{ schemaVersion: 1; status: "found"; profile: Pick<import("./api").PublicAgentProfile, "name" | "avatarUrl" | "profileHref" | "awards"> }> {
  return serverApiFetch(`/api/public/agents/${encodeURIComponent(id)}/card`, { cache: "no-store" });
}
