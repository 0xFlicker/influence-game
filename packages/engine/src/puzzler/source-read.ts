/** Repeat only the explicit preparation response, keeping the caller's URL, authentication and abort signal. */
export async function readPuzzlerSourceResponse(request: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  while (true) {
    signal?.throwIfAborted();
    const response = await request();
    if (response.status !== 202) return response;
    const pending: unknown = await response.json();
    if (!pending || typeof pending !== "object" || !("status" in pending) || pending.status !== "preparing" ||
        !("retryAfterMs" in pending) || typeof pending.retryAfterMs !== "number" ||
        !Number.isInteger(pending.retryAfterMs) || pending.retryAfterMs <= 0 || pending.retryAfterMs > 30_000) {
      throw new Error("Invalid Puzzler replay preparation response");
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
