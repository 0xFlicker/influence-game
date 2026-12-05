import { gameHref as sharedGameHref } from "@influence/engine/game-links";
export * from "@influence/engine/game-links";

export function gameTrailerHref(gameIdOrSlug: string): string {
  return `${sharedGameHref(gameIdOrSlug)}/trailer`;
}
