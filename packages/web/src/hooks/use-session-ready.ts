"use client";

import { useEffect } from "react";
import { subscribeAuthSessionEvents } from "@/lib/auth-session-events";
import {
  expectedUserIdForToken,
  getAuthGeneration,
  getAuthToken,
  sameSessionSubject,
} from "@/lib/api/session";

type SessionRead = (isCurrent: () => boolean) => void;

/** Same-account token rotation is safe. Replacing the session or its owner is not. */
export function captureSession() {
  const generation = getAuthGeneration();
  const token = getAuthToken();
  return {
    ownerId: expectedUserIdForToken(token),
    isCurrent: () => generation === getAuthGeneration() && sameSessionSubject(token, getAuthToken()),
  };
}

/**
 * Coalesce ready notifications in the same turn, including the initial read.
 * A later event, logout or cleanup invalidates an outstanding read immediately.
 * Use isCurrent after awaiting data, before copying it into component state.
 * Security-sensitive invalidation and sign-out use synchronous events directly.
 */
export function subscribeSessionReady(
  read: SessionRead,
  { ownerId, initial = false }: { ownerId?: string | null; initial?: boolean } = {},
): () => void {
  if (typeof window === "undefined") return () => {};
  let revision = 0;
  const cancel = () => { revision += 1; };
  const schedule = () => {
    const request = ++revision;
    const session = captureSession();
    if (ownerId && session.ownerId && ownerId !== session.ownerId) return;
    const isCurrent = () => request === revision && session.isCurrent();
    queueMicrotask(() => {
      if (isCurrent()) read(isCurrent);
    });
  };
  const unsubscribe = subscribeAuthSessionEvents({
    "auth:session-ready": schedule,
    "auth:logout-started": cancel,
    "auth:session-cleared": cancel,
    "auth:expired": cancel,
  });
  if (initial) schedule();
  return () => {
    cancel();
    unsubscribe();
  };
}

/** Run a stable read callback on mount and again when the House session becomes ready. */
export function useSessionReady(read: SessionRead, ownerId?: string | null): void {
  useEffect(
    () => subscribeSessionReady(read, { ownerId, initial: true }),
    [read, ownerId],
  );
}
