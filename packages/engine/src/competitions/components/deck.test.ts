import { expect, test } from "bun:test";
import { dealHands, shuffleDeck } from "./deck";

test("round-robin hands preserve the original cards and remaining draw order", () => {
  const cards = Object.freeze(["A", "A", "B", "C", "D", "E", "F"]);
  expect(dealHands(cards, ["x", "y"], 2)).toEqual({
    hands: [{ playerId: "x", cards: ["A", "B"] }, { playerId: "y", cards: ["A", "C"] }], remaining: ["D", "E", "F"],
  });
  expect(() => dealHands(cards, ["x", "y"], 4)).toThrow();
  expect(() => dealHands(cards, ["x", "x"], 1)).toThrow();
  expect(() => dealHands(cards, [], 1)).toThrow();
  expect(() => dealHands(cards, ["x"], 1.5)).toThrow();
});

test("named shuffles preserve copies and change with the seed and draw name", () => {
  const cards = Object.freeze(["A", "A", "B", "C", "D", "E", "F"]);
  const deck = shuffleDeck("island", "secret", cards);
  expect(deck).toEqual(shuffleDeck("island", "secret", cards));
  expect(deck.toSorted()).toEqual([...cards]);
  expect(deck).not.toEqual(shuffleDeck("island", "priority", cards));
  expect(deck).not.toEqual(shuffleDeck("docks", "secret", cards));
  expect(() => shuffleDeck("", "secret", cards)).toThrow();
});
