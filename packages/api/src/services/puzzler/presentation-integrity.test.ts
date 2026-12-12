import { expect, test } from "bun:test";
import { assertPresentationSuffix } from "./presentation-integrity";

const accepted = [
  { gameId: "match", sequence: 4, priorHash: "third", eventHash: "fourth" },
  { gameId: "match", sequence: 5, priorHash: "fourth", eventHash: "fifth" },
];
const prefix = { sequence: 3, hash: "third" }, head = { sequence: 5, hash: "fifth" };
test("a retained Watch prefix resumes exactly through the accepted match head", () => {
  expect(() => assertPresentationSuffix(accepted, "match", prefix, head)).not.toThrow();
  expect(() => assertPresentationSuffix([], "match", head, head)).not.toThrow();
});
test("a resumed projection cannot silently skip dialogue, mix matches or change its binding", () => {
  expect(() => assertPresentationSuffix(accepted.slice(1), "match", prefix, head)).toThrow("not contiguous");
  expect(() => assertPresentationSuffix(accepted, "other", prefix, head)).toThrow("not contiguous");
  expect(() => assertPresentationSuffix(accepted, "match", { ...prefix, hash: "other" }, head)).toThrow("not contiguous");
  expect(() => assertPresentationSuffix(accepted, "match", prefix, { ...head, hash: "other" })).toThrow("does not reach");
});
