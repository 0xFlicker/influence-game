import type { WerewolfPresentation } from "@influence/engine/werewolf/presentation";
import { anonymousApiFetch, apiFetch, resolveApiUrl, type GameStatus, type SavedAgent } from "./api";
import type { WerewolfAudience } from "@influence/engine/werewolf/observation";
import type { WerewolfWatchPosition } from "@influence/engine/werewolf/watch-contract";
import type { WerewolfPreset } from "@influence/engine/werewolf/types";

export interface WerewolfGameSummary { episode?: import("./api").EpisodePresentation; mediaProduction?: import("@influence/engine/house-participation").GameMediaProductionFlags; gameKind: "werewolf"; id: string; slug: string; status: GameStatus; playerCount: number; joinedPlayers: number; modelLabel: string; createdAt: string; completedAt?: string }
export interface WerewolfLobbyData {
  episode?: import("./api").EpisodePresentation;
  mediaProduction?: import("@influence/engine/house-participation").GameMediaProductionFlags;
  id: string; slug: string; visibility: import("./api").GameVisibility; status: GameStatus; started: boolean; playerCount: number; modelLabel: string; preset: WerewolfPreset;
  trackType?: import("./api").TrackType;
  hasCustomHost?: boolean;
  players: Array<{ id: string; agentProfileId: string | null; ownerPublicId: string | null; name: string; avatarUrl: string | null; personaKey: SavedAgent["personaKey"]; available: boolean }>;
}
export const listWerewolfGames = (signal?: AbortSignal) => apiFetch<WerewolfGameSummary[]>("/api/werewolf", { cache: "no-store", signal });
/** Expensive, uncapped read used only while searching the game library. */
export const listWerewolfGamesForSearch = (signal?: AbortSignal) => apiFetch<WerewolfGameSummary[]>("/api/werewolf-search", { cache: "no-store", signal });
export interface CreateWerewolfParams {
  visibility: import("./api").GameVisibility;
  preset: WerewolfPreset; setup: import("@influence/engine/werewolf/types").WerewolfSetup;
  maxDays: number; modelRouting?: import("@influence/engine/game-model-routing").GameModelRouting; providerManifest?: import("./api").GameProviderManifestEntry[];
  personaPool: import("./api").PersonaKey[]; fillStrategy: "balanced" | "random"; audioMode?: boolean; visualMode: boolean; visualFailurePolicy?: "best_effort" | "require_visuals";
  visualImageModel?: import("@influence/engine/visual-mode").VisualImageModelId;
  visualFallbackImageModel?: import("@influence/engine/visual-mode").VisualFallbackImageModelId;
  visualFallbackTrigger?: import("@influence/engine/visual-mode").VisualFallbackTrigger;
}
export const createWerewolfLobby = (params: CreateWerewolfParams) =>
  apiFetch<{ id: string; slug: string }>("/api/werewolf/lobbies", { method: "POST", body: JSON.stringify(params) });
export const getWerewolfLobby = async (id: string, signal?: AbortSignal) => {
  const data = await apiFetch<WerewolfLobbyData>(`/api/werewolf/${encodeURIComponent(id)}/lobby`, { cache: "no-store", signal });
  return { ...data, players: data.players.map(player => ({ ...player, avatarUrl: player.avatarUrl ? resolveApiUrl(player.avatarUrl) : null })) };
};
export const joinWerewolfLobby = (
  id: string,
  agentProfileId: string,
  options?: { acceptedMaxFrontierCredits?: number; useDefaultModel?: boolean },
) =>
  apiFetch(`/api/werewolf/${encodeURIComponent(id)}/join`, {
    method: "POST",
    body: JSON.stringify({
      agentProfileId,
      ...(options?.acceptedMaxFrontierCredits !== undefined
        ? { acceptedMaxFrontierCredits: options.acceptedMaxFrontierCredits }
        : {}),
      ...(options?.useDefaultModel !== undefined
        ? { useDefaultModel: options.useDefaultModel }
        : {}),
    }),
  });
export const leaveWerewolfLobby = (id: string, playerId: string) => apiFetch(`/api/werewolf/${encodeURIComponent(id)}/seats/${encodeURIComponent(playerId)}`, { method: "DELETE" });
export const fillWerewolfLobby = (id: string) => apiFetch(`/api/werewolf/${encodeURIComponent(id)}/fill`, { method: "POST" });
export const startWerewolfLobby = (id: string) => apiFetch(`/api/werewolf/${encodeURIComponent(id)}/start`, { method: "POST" });
export const stopWerewolf = (id: string) => apiFetch(`/api/werewolf/${encodeURIComponent(id)}/stop`, { method: "POST" });
export const setWerewolfHidden = (id: string, hidden: boolean) => apiFetch<{hidden: boolean}>(
  `/api/admin/werewolf/${encodeURIComponent(id)}/visibility`,
  {method: "PATCH", body: JSON.stringify({hidden})},
);

export async function getWerewolfPresentation(slug: string, audience: WerewolfAudience, cursor: number | null, signal?: AbortSignal, publishedBefore?: string): Promise<WerewolfPresentation> {
  const data = await apiFetch<WerewolfPresentation>(`/api/werewolf/${encodeURIComponent(slug)}/presentation?audience=${audience}${cursor === null ? "" : `&cursor=${cursor}`}${publishedBefore ? `&publishedBefore=${encodeURIComponent(publishedBefore)}` : ""}`, { cache: "no-store", signal });
  const image = (url: string) => url ? resolveApiUrl(url) : url;
  return { ...data, view: { ...data.view, players: data.view.players.map(p => ({ ...p, avatarUrl: p.avatarUrl ? image(p.avatarUrl) : null, fullBodyReferenceUrl: p.fullBodyReferenceUrl ? image(p.fullBodyReferenceUrl) : null })) }, scene: data.scene ? { ...data.scene, imageUrl: image(data.scene.imageUrl), ...(data.scene.shots ? { shots: { ...data.scene.shots, groups: data.scene.shots.groups.map(s => ({ ...s, imageUrl: image(s.imageUrl) })), overview: data.scene.shots.overview ? { ...data.scene.shots.overview, imageUrl: image(data.scene.shots.overview.imageUrl) } : null } } : {}) } : null };
}

const resolveWatchPlayerUrls = <T extends { avatarUrl: string | null; fullBodyReferenceUrl?: string | null }>(player: T): T => ({
  ...player,
  avatarUrl: player.avatarUrl ? resolveApiUrl(player.avatarUrl) : null,
  fullBodyReferenceUrl: player.fullBodyReferenceUrl ? resolveApiUrl(player.fullBodyReferenceUrl) : null,
});

export function resolveWerewolfWatchWindowUrls(
  data: import("@influence/engine/werewolf/watch-contract").WerewolfWatchWindow,
): import("@influence/engine/werewolf/watch-contract").WerewolfWatchWindow {
  return {
    ...data,
    players: data.players.map(resolveWatchPlayerUrls),
    moments: data.moments.map(m => ({
      ...m,
      snapshot: { ...m.snapshot, players: m.snapshot.players.map(resolveWatchPlayerUrls) },
      ...(m.night ? { night: { ...m.night, before: { ...m.night.before, players: m.night.before.players.map(resolveWatchPlayerUrls) } } } : {}),
      ...(m.wolfForms ? { wolfForms: Object.fromEntries(Object.entries(m.wolfForms).map(([playerId, url]) => [playerId, resolveApiUrl(url)])) } : {}),
    })),
    media: Object.fromEntries(Object.entries(data.media).map(([key, scene]) => [key, {
      ...scene,
      imageUrl: resolveApiUrl(scene.imageUrl),
      ...(scene.shots ? {
        shots: {
          ...scene.shots,
          groups: scene.shots.groups.map(shot => ({ ...shot, imageUrl: resolveApiUrl(shot.imageUrl) })),
          overview: scene.shots.overview ? { ...scene.shots.overview, imageUrl: resolveApiUrl(scene.shots.overview.imageUrl) } : null,
        },
      } : {}),
    }])),
  };
}

export async function getWerewolfWatch(slug: string, audience: WerewolfAudience, fromCursor: number, signal: AbortSignal, publishedBefore: string, anonymous = false) {
  const data = await (anonymous ? anonymousApiFetch : apiFetch)<import("@influence/engine/werewolf/watch-contract").WerewolfWatchWindow>(`/api/werewolf/${encodeURIComponent(slug)}/watch?audience=${audience}&fromCursor=${fromCursor}&limit=32&publishedBefore=${encodeURIComponent(publishedBefore)}`, {cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)])});
  return resolveWerewolfWatchWindowUrls(data);
}

export function getWerewolfWatchPosition(slug: string, from: WerewolfAudience, to: WerewolfAudience, cursor: number, cue: string, signal: AbortSignal, anonymous = false) {
  const query = new URLSearchParams({from, to, cursor:String(cursor), cue});
  return (anonymous ? anonymousApiFetch : apiFetch)<WerewolfWatchPosition>(`/api/werewolf/${encodeURIComponent(slug)}/watch-position?${query}`, {cache:"no-store", signal:AbortSignal.any([signal, AbortSignal.timeout(45_000)])});
}
