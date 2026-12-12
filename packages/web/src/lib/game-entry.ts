import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { ApiError, apiFetch } from "./api";
import { gamePathSegment } from "./game-links";

export interface GameEntryIdentity { id: string; slug: string; gameKind: "influence" | "werewolf" | "puzzler"; visibility: import("./api").GameVisibility }
export async function getGameEntry(key: string, signal?: AbortSignal): Promise<GameEntryIdentity> {
  const entry = await apiFetch<GameEntryIdentity>(`/api/game-entries/${gamePathSegment(key)}`, { signal, cache: "no-store" });
  if (!isOrdinaryGameKind(entry.gameKind) && entry.gameKind !== "puzzler") throw new ApiError(404, "Game not found");
  return entry;
}
