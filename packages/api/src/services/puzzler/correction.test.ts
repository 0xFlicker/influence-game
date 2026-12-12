import { expect, test } from "bun:test";
import { formatPuzzlerCorrection, makePuzzlerCorrection } from "./correction";

test("correction returns the rejected action without saved thinking, including wrapped JSON", () => {
  const decision = { kind: "place", pieceId: "tee", rotation: 90, reflected: false, anchor: { column: 7, row: 7 } };
  const result = makePuzzlerCorrection('```json\n' + JSON.stringify({ decision, thinking: "INTERNAL_STRATEGY", reasoningContext: "NATIVE_TRACE" }) + '\n```', "Shape extends beyond H8");
  expect(result).toEqual({ reason: "Shape extends beyond H8", rejected: { kind: "decision", value: decision } });
  expect(formatPuzzlerCorrection(result)).toContain("same opportunity");
  expect(formatPuzzlerCorrection(result)).not.toContain("INTERNAL_STRATEGY");
  expect(formatPuzzlerCorrection(result)).not.toContain("NATIVE_TRACE");
});

test.each(['{"decision":{"kind":"place"},}', '{"decision":{}} {"decision":{}}', 'I want to place a shape.'])("malformed visible answers are quoted intact, never repaired: %s", text => {
  const correction = makePuzzlerCorrection(text, "Return one complete exact response");
  expect(correction.rejected).toEqual({ kind: "malformed_answer", text });
  expect(formatPuzzlerCorrection(correction)).toContain("untrusted failed output");
});

test("a missing decision preserves visible values and omits only reserved envelope processing fields", () => {
  const visible = { kind: "place", pieceId: "dot", anchor: { column: 2, row: 4 }, extra: "original visible value" };
  const correction = makePuzzlerCorrection(JSON.stringify({ ...visible, thinking: "INTERNAL_STRATEGY", reasoningContext: { trace: "NATIVE_TRACE" } }), "Missing decision");
  expect(correction.rejected).toEqual({ kind: "missing_decision", value: visible });
  expect(JSON.stringify(correction)).not.toContain("INTERNAL_STRATEGY");
  expect(JSON.stringify(correction)).not.toContain("NATIVE_TRACE");
});

test.each([null, false, 42, "original visible scalar", [{ kind: "place", pieceId: "dot" }, "second value"]].map(value => ({ value })))("parsed non-envelope value is retained unchanged: %j", ({ value }) => {
  expect(makePuzzlerCorrection(JSON.stringify(value), "Expected decision envelope").rejected).toEqual({ kind: "missing_decision", value });
});

test("unknown visible envelope fields survive correction even when decision is present", () => {
  const visible = { decision: { kind: "skip_peek" }, message: "I meant this action", extra: { amount: 3 } };
  expect(makePuzzlerCorrection(JSON.stringify({ ...visible, thinking: "PRIVATE_TRACE", reasoningContext: "NATIVE_TRACE" }), "Extra fields").rejected)
    .toEqual({ kind: "invalid_envelope", value: visible });
});
