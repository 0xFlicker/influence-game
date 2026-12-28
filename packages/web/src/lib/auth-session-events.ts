import type { AuthSessionEvent } from "./auth-session-coordinator";
import type { AuthenticatedPublicIdentity, InfluenceSessionResult } from "./api/session-types";

/** A plain expired event requests expiry. The coordinator marks its own notification. */
type AuthEventDetails = Record<Exclude<AuthSessionEvent, "auth:expired">, null> & {
  "auth:expired": { coordinated: true } | null;
  "auth:session-refreshed": InfluenceSessionResult;
  "auth:logout-started": null;
  "auth:identity-updated": AuthenticatedPublicIdentity;
  "auth:open-sign-in": null;
  "auth:open-create-account": null;
  "auth:open-link-password": { email?: string } | null;
  "auth:open-reset-password": { email?: string } | null;
};

export type AuthSessionHandlers = {
  [Name in keyof AuthEventDetails]?: (event: CustomEvent<AuthEventDetails[Name]>) => void;
};

/** Dispatch synchronously so logout, handoff cancellation and token rotation stay ordered. */
export function emitAuthSessionEvent<Name extends keyof AuthEventDetails>(
  event: Name,
  ...args: null extends AuthEventDetails[Name]
    ? [detail?: NonNullable<AuthEventDetails[Name]>]
    : [detail: AuthEventDetails[Name]]
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(event, { detail: args[0] ?? null }));
}

/** Each subscription owns its listeners, even if two consumers pass the same callback. */
export function subscribeAuthSessionEvents(handlers: AuthSessionHandlers): () => void {
  if (typeof window === "undefined") return () => {};
  const target = window;
  const entries: [string, EventListener][] = [];
  for (const [event, handler] of Object.entries(handlers)) {
    if (!handler) continue;
    // Native addEventListener erases the name/detail pairing above.
    const listener: EventListener = (message) => (handler as EventListener)(message);
    target.addEventListener(event, listener);
    entries.push([event, listener]);
  }
  return () => {
    for (const [event, listener] of entries) target.removeEventListener(event, listener);
  };
}
