import { ApiError, apiFetch, getAuthToken } from "@/lib/api";
import { getAuthGeneration, sameSessionSubject } from "@/lib/api/session";

export interface CharacterReferenceJobSnapshot<TResult> {
  status: string;
  stage: string;
  error: string | null;
  errorCode: string | null;
  retryable: boolean;
  result: TResult | null;
  createdAt: string;
}

const TERMINAL_STATUSES = new Set(["ready", "failed", "selected", "discarded"]);
const FALLBACK_POLL_MS = 500;
const SSE_STREAM_TIMEOUT_MS = 32_000;

export function isTerminalReferenceStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

function isConnectionLostError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
  }
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
}

function closeStream(source: Pick<ReadableStream, "cancel">, signal: AbortSignal): void {
  // Disconnecting is best effort. A close failure must not replay an accepted terminal frame.
  void source.cancel().catch(() => {
    if (!signal.aborted) console.warn("[CharacterReference] Could not close the status stream");
  });
}

function parseSseBlock(block: string): { event: string; data: string } | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? "" : rawLine.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (!dataLines.length && event === "message") return null;
  return { event, data: dataLines.join("\n") };
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Observes a character-reference generation job using Server-Sent Events
 * (`/api/agent-profiles/visual-references/:id/events`) for near-instant stage
 * and full-body preview updates, falling back automatically to fast 500ms GET
 * polling when SSE is unavailable or unsupported.
 */
export async function observeCharacterReferenceJob<TResult>(options: {
  requestId: string;
  deadlineMs: number;
  signal?: AbortSignal;
  isCurrent: () => boolean;
  onSnapshot: (snapshot: CharacterReferenceJobSnapshot<TResult>) => void;
  onConnectionChecking?: (checking: boolean) => void;
  pollIntervalMs?: number;
}): Promise<CharacterReferenceJobSnapshot<TResult> | null> {
  const {
    requestId,
    deadlineMs,
    signal,
    isCurrent,
    onSnapshot,
    onConnectionChecking,
    pollIntervalMs = FALLBACK_POLL_MS,
  } = options;

  const path = `/api/agent-profiles/visual-references/${encodeURIComponent(requestId)}`;
  const generation = getAuthGeneration();
  const owner = getAuthToken();
  // Reconnects and polling span multiple requests. Keep them on the original editor's account.
  const active = () => !signal?.aborted && isCurrent()
    && generation === getAuthGeneration() && sameSessionSubject(owner, getAuthToken());
  let useSse = typeof ReadableStream !== "undefined" && typeof TextDecoder !== "undefined";
  let sseFailures = 0;
  let pollFailures = 0;

  while (Date.now() < deadlineMs) {
    if (!active()) return null;

    if (useSse) {
      const remaining = Math.max(1_000, deadlineMs - Date.now());
      const streamSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(SSE_STREAM_TIMEOUT_MS, remaining))])
        : AbortSignal.timeout(Math.min(SSE_STREAM_TIMEOUT_MS, remaining));
      try {
        // The browser transport handles auth, refresh and database wakes.
        // Return the response intact so the SSE reader owns its body.
        const response = await apiFetch(
          `${path}/events`,
          {
            method: "GET",
            headers: { Accept: "text/event-stream" },
            credentials: "include",
            signal: streamSignal,
          },
          async response => response,
        );
        if (!active()) {
          if (response.body) closeStream(response.body, streamSignal);
          return null;
        }

        const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
        if (!contentType.includes("text/event-stream") || !response.body) {
          // Proxy or test harness does not serve SSE; fall back cleanly to GET polling.
          useSse = false;
          if (contentType.includes("application/json")) {
            const snapshot = (await response.json()) as CharacterReferenceJobSnapshot<TResult>;
            if (!active()) return null;
            if (snapshot && typeof snapshot.status === "string") {
              onSnapshot(snapshot);
              if (isTerminalReferenceStatus(snapshot.status)) {
                return snapshot;
              }
              await sleepWithSignal(pollIntervalMs, signal);
            }
          } else if (response.body) {
            closeStream(response.body, streamSignal);
          }
          continue;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let shouldReconnect = false;
        let receivedEvent = false;

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (!active()) return null;
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? "";
            for (const block of blocks) {
              if (!active()) return null;
              const parsed = parseSseBlock(block);
              if (!parsed) continue;
              if (parsed.event === "reconnect") {
                receivedEvent = true;
                sseFailures = 0;
                pollFailures = 0;
                onConnectionChecking?.(false);
                shouldReconnect = true;
                break;
              }
              if (parsed.event === "status" && parsed.data) {
                const snapshot = JSON.parse(parsed.data) as CharacterReferenceJobSnapshot<TResult>;
                receivedEvent = true;
                sseFailures = 0;
                pollFailures = 0;
                onConnectionChecking?.(false);
                onSnapshot(snapshot);
                if (isTerminalReferenceStatus(snapshot.status)) {
                  return snapshot;
                }
              }
            }
            if (shouldReconnect) break;
          }
          const trailing = buffer.trim();
          if (!shouldReconnect && trailing) {
            const parsed = parseSseBlock(trailing);
            if (parsed?.event === "status" && parsed.data) {
              const snapshot = JSON.parse(parsed.data) as CharacterReferenceJobSnapshot<TResult>;
              receivedEvent = true;
              sseFailures = 0;
              pollFailures = 0;
              onConnectionChecking?.(false);
              onSnapshot(snapshot);
              if (isTerminalReferenceStatus(snapshot.status)) {
                return snapshot;
              }
            }
          }
        } finally {
          closeStream(reader, streamSignal);
        }

        if (shouldReconnect) continue;
        if (!receivedEvent && ++sseFailures >= 2) {
          useSse = false;
          continue;
        }
        // Stream ended early without terminal state; pause briefly before reconnecting.
        await sleepWithSignal(250, signal);
        continue;
      } catch (error) {
        if (!active()) return null;
        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403) throw error;
          useSse = false;
          continue;
        }
        if (++sseFailures >= 2) {
          useSse = false;
        } else {
          onConnectionChecking?.(true);
          await sleepWithSignal(350, signal);
        }
        continue;
      }
    }

    // Fallback: fast 500ms GET polling
    try {
      const job = await apiFetch<CharacterReferenceJobSnapshot<TResult>>(
        path,
        {
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
            : AbortSignal.timeout(5_000),
        },
      );
      if (!active()) return null;
      pollFailures = 0;
      onConnectionChecking?.(false);
      onSnapshot(job);
      if (isTerminalReferenceStatus(job.status)) {
        return job;
      }
      await sleepWithSignal(pollIntervalMs, signal);
    } catch (error) {
      if (!active()) return null;
      if (!isConnectionLostError(error)) throw error;
      onConnectionChecking?.(true);
      if (++pollFailures >= 4) {
        throw new ApiError(503, "Image status unavailable", "artwork_status_unknown");
      }
      await sleepWithSignal(Math.max(pollIntervalMs, 1_000), signal);
    }
  }

  if (!active()) return null;
  throw new ApiError(503, "Image status unavailable", "artwork_status_unknown");
}
