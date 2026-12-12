/** Output failures consume a finite policy; provider availability faults do not. */
export const PUZZLER_OUTPUT_ATTEMPTS = 3;

/** Only responses capable of failing output validation spend a correction. */
export function consumesPuzzlerCorrection(kind: string | null): boolean {
  return kind !== null && ["refusal", "empty_output", "malformed_output", "wrong_tool", "undecodable_structured_output"].includes(kind);
}
