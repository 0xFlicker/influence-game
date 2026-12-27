import type { AuthSessionEvent } from "./auth-session-coordinator";
import type { InfluenceSessionResult } from "./api/session-types";

type SessionNotification =
  | [event: AuthSessionEvent | "auth:logout-started"]
  | [event: "auth:expired", detail: { coordinated: true }]
  | [event: "auth:session-refreshed", detail: InfluenceSessionResult];

/** Browser notifications only. The session coordinator still owns state transitions. */
export function emitAuthSessionEvent(...[event, detail]: SessionNotification): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(event, { detail }));
}

/** Capture both target and handlers at subscription so teardown always removes the original listeners. */
export function subscribeAuthSessionEvents(
  handlers: Partial<Record<SessionNotification[0], EventListener>>,
): () => void {
  if (typeof window === "undefined") return () => {};
  const target = window;
  const entries = Object.entries(handlers);
  for (const [event, handler] of entries) target.addEventListener(event, handler);
  return () => {
    for (const [event, handler] of entries) target.removeEventListener(event, handler);
  };
}
