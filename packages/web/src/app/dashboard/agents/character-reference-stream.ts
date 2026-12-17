import {
  ApiError,
  apiFetch,
  getAuthToken,
  refreshInfluenceSession,
  resolveApiUrl,
} from "@/lib/api";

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

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function isConnectionLostError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
  }
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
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

  let useSse = typeof ReadableStream !== "undefined" && typeof TextDecoder !== "undefined";
  let sseFailures = 0;
  let pollFailures = 0;
  let refreshedAuth = false;

  while (Date.now() < deadlineMs) {
    if (signal?.aborted || !isCurrent()) return null;

    if (useSse) {
      const remaining = Math.max(1_000, deadlineMs - Date.now());
      const streamSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(SSE_STREAM_TIMEOUT_MS, remaining))])
        : AbortSignal.timeout(Math.min(SSE_STREAM_TIMEOUT_MS, remaining));
      const token = getAuthToken();
      const headers: Record<string, string> = { Accept: "text/event-stream" };
      if (token) headers.Authorization = `Bearer ${token}`;

      try {
        const response = await fetch(
          resolveApiUrl(
            `/api/agent-profiles/visual-references/${encodeURIComponent(requestId)}/events`,
          ),
          {
            method: "GET",
            headers,
            credentials: "include",
            signal: streamSignal,
          },
        );
        if (signal?.aborted || !isCurrent()) return null;

        if (response.status === 401 && !refreshedAuth) {
          refreshedAuth = true;
          const refreshed = await refreshInfluenceSession({ signal });
          if (refreshed?.token) continue;
        }

        const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
        if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
          // Proxy or test harness does not serve SSE; fall back cleanly to GET polling.
          useSse = false;
          if (response.ok && contentType.includes("application/json")) {
            const snapshot = (await response.json()) as CharacterReferenceJobSnapshot<TResult>;
            if (snapshot && typeof snapshot.status === "string") {
              onSnapshot(snapshot);
              if (isTerminalReferenceStatus(snapshot.status)) {
                return snapshot;
              }
              await sleepWithSignal(pollIntervalMs, signal);
            }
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
            if (signal?.aborted || !isCurrent()) return null;
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? "";
            for (const block of blocks) {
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
          void reader.cancel().catch(() => {});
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
        if (signal?.aborted || !isCurrent()) return null;
        if (isAbortError(error) && signal?.aborted) return null;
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
        `/api/agent-profiles/visual-references/${encodeURIComponent(requestId)}`,
        {
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
            : AbortSignal.timeout(5_000),
        },
      );
      if (signal?.aborted || !isCurrent()) return null;
      pollFailures = 0;
      onConnectionChecking?.(false);
      onSnapshot(job);
      if (isTerminalReferenceStatus(job.status)) {
        return job;
      }
      await sleepWithSignal(pollIntervalMs, signal);
    } catch (error) {
      if (signal?.aborted || !isCurrent()) return null;
      if (!isConnectionLostError(error)) throw error;
      onConnectionChecking?.(true);
      if (++pollFailures >= 4) {
        throw new ApiError(503, "Image status unavailable", "artwork_status_unknown");
      }
      await sleepWithSignal(Math.max(pollIntervalMs, 1_000), signal);
    }
  }

  if (signal?.aborted || !isCurrent()) return null;
  throw new ApiError(503, "Image status unavailable", "artwork_status_unknown");
}
