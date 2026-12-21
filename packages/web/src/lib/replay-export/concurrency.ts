/**
 * Browser-safe bounded-concurrency worker pool with sibling cancellation and full settlement.
 * Kept free of `node:*` imports so client bundles (e.g., Producer Studio) can safely share it.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  signal?.throwIfAborted();
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  const innerAbort = new AbortController();
  const effectiveSignal = signal ? AbortSignal.any([signal, innerAbort.signal]) : innerAbort.signal;
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown = null;

  await Promise.allSettled(
    Array.from({ length: limit }, async () => {
      while (!hasError && !effectiveSignal.aborted) {
        const index = nextIndex++;
        if (index >= items.length) return;
        try {
          await worker(items[index]!, index, effectiveSignal);
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
            innerAbort.abort(error);
          }
          return;
        }
      }
    }),
  );

  if (hasError) throw firstError;
  signal?.throwIfAborted();
}
