/** Operator runtime safeguard. This never meters a contestant's turn or communication. */
export const PUZZLER_EXECUTION_WINDOW_MS = 360 * 60_000;

export class PuzzlerTimeoutError extends Error {
  constructor() { super("Puzzler reached the end of its execution window"); }
}

export function executionDeadline(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid Puzzler execution deadline");
  return value;
}

export function remainingExecutionTime(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new PuzzlerTimeoutError();
  return remaining;
}
