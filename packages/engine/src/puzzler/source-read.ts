/** Repeat only the explicit preparation response, pinning the first accepted sequence until the picture is ready. */
export async function readPuzzlerSourceResponse(request: (sequence?: number) => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  let sequence: number | undefined;
  while (true) {
    signal?.throwIfAborted();
    const response = await request(sequence);
    if (response.status !== 202) return response;
    const pending: unknown = await response.json();
    if (!pending || typeof pending !== "object" || !("status" in pending) || pending.status !== "preparing" ||
        !("retryAfterMs" in pending) || typeof pending.retryAfterMs !== "number" ||
        !Number.isInteger(pending.retryAfterMs) || pending.retryAfterMs <= 0 || pending.retryAfterMs > 30_000) {
      throw new Error("Invalid Puzzler replay preparation response");
    }
    if ("sequence" in pending) {
      const next = pending.sequence;
      if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 1 || (sequence !== undefined && sequence !== next)) {
        throw new Error("Unexpected replay position during preparation");
      }
      sequence = next;
    }
    const delay = pending.retryAfterMs;
    await new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, delay);
      function stop() { clearTimeout(timer); reject(signal?.reason); }
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}
