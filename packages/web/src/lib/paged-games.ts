import type { GameSummary } from "@/lib/api";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { WerewolfGameSummary } from "@/lib/werewolf-api";

export type PagedGameItem = { kind: "influence"; game: GameSummary } | { kind: "werewolf"; game: WerewolfGameSummary };
export type PagedGamesPage = { items: PagedGameItem[]; nextCursor: string | null };

export function decodePagedGamesPage(value: unknown): PagedGamesPage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid library response");
  const data = value as { items?: unknown; nextCursor?: unknown };
  if (!Array.isArray(data.items) || data.items.length > 20 || !(data.nextCursor === null || (typeof data.nextCursor === "string" && data.nextCursor.length > 0 && data.nextCursor.length <= 8192 && /^[A-Za-z0-9_-]+$/.test(data.nextCursor)))) throw new Error("Invalid library response");
  const items: PagedGameItem[] = [];
  for (const item of data.items) {
    if (!item || typeof item !== "object" || typeof item.kind !== "string" || !item.kind) throw new Error("Invalid library response");
    // A cached page from another release can contain kinds this library cannot show.
    if (!isOrdinaryGameKind(item.kind)) continue;
    if (!item.game || typeof item.game.id !== "string" || !item.game.id) throw new Error("Invalid library response");
    if ("gameKind" in item.game && item.game.gameKind !== item.kind) continue;
    items.push(item);
  }
  return { items, nextCursor: data.nextCursor };
}
