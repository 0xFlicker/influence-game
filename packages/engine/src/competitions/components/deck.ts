import { canonicalDigest } from "../schemas";

/** A named shuffle in a frozen match. Equal card values still occupy distinct slots. */
export function shuffleDeck<T>(seed: string, draw: string, cards: readonly T[]): T[] {
  if (!seed || !draw) throw new Error("A shuffle needs a match seed and a draw name");
  return cards.map((value, index) => ({ value, index, key: canonicalDigest({ seed, draw, index }) }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.index - b.index)
    .map(entry => entry.value);
}

/** Deal one card to each seat per pass; preserve draw order in the undealt pile. */
export function dealHands<T>(cards: readonly T[], seats: readonly string[], handSize: number) {
  if (!seats.length || seats.some(seat => !seat) || new Set(seats).size !== seats.length)
    throw new Error("A deal needs distinct, nonempty seat names");
  if (!Number.isSafeInteger(handSize) || handSize < 0 || handSize > Math.floor(cards.length / seats.length))
    throw new Error("The deck must contain enough cards for every hand");
  return {
    hands: seats.map((playerId, index) => ({
      playerId, cards: Array.from({ length: handSize }, (_, pass) => cards[pass * seats.length + index]!),
    })),
    remaining: cards.slice(handSize * seats.length),
  };
}
