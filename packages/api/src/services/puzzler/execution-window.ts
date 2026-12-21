import {
  DurableExecutionWindowError,
  assertExecutionWindowRemaining,
  validateExecutionDeadline,
} from "@influence/engine/durable-kernel";

/** Operator runtime safeguard. This never meters a contestant's turn or communication. */
export const PUZZLER_EXECUTION_WINDOW_MS = 360 * 60_000;

export class PuzzlerTimeoutError extends DurableExecutionWindowError {
  constructor() {
    super("Puzzler reached the end of its execution window");
    this.name = "PuzzlerTimeoutError";
  }
}

export function executionDeadline(value: unknown): number {
  return validateExecutionDeadline(value, "Invalid Puzzler execution deadline");
}

export function remainingExecutionTime(deadline: number): number {
  return assertExecutionWindowRemaining(deadline, Date.now(), () => new PuzzlerTimeoutError());
}
