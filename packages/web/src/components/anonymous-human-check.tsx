"use client";

import { useEffect, useRef, useState } from "react";
import { warmAnonymousHumanVerification } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { loadTurnstileApi } from "@/lib/turnstile-loader";

export const ANONYMOUS_CREATION_TURNSTILE_ACTION = "house_anonymous_create";
const TURNSTILE_STARTUP_TIMEOUT_MS = 20_000;

export type AnonymousHumanCheckState =
  | "idle"
  | "warming"
  | "ready"
  | "error"
  | "unavailable";

export function AnonymousHumanCheck({
  resetKey = 0,
  promptNotice,
  pending = false,
  startupTimeoutMs = TURNSTILE_STARTUP_TIMEOUT_MS,
  variant = "campaign",
  onProofChange,
  onStateChange,
  onRetry,
}: {
  resetKey?: number;
  promptNotice?: string;
  pending?: boolean;
  startupTimeoutMs?: number;
  variant?: "campaign" | "creator";
  onProofChange: (proof: string) => void;
  onStateChange?: (state: AnonymousHumanCheckState) => void;
  onRetry?: () => void;
}) {
  const { TURNSTILE_SITE_KEY: siteKey } = useRuntimeConfig();
  const [challenge, setChallenge] = useState(0);
  const attemptKey = `${siteKey ?? ""}:${resetKey}:${challenge}`;
  const [attemptState, setAttemptState] = useState<{
    key: string;
    state: AnonymousHumanCheckState;
    interactive: boolean;
    notice: string;
  }>({
    key: attemptKey,
    state: "idle",
    interactive: false,
    notice: "",
  });
  const state: AnonymousHumanCheckState =
    attemptState.key === attemptKey ? attemptState.state : "idle";
  const interactive =
    attemptState.key === attemptKey ? attemptState.interactive : false;
  const notice = attemptState.key === attemptKey ? attemptState.notice : "";

  const containerRef = useRef<HTMLDivElement>(null);
  const warmAbortRef = useRef<AbortController | null>(null);
  const attemptRef = useRef(0);
  const removeWidgetRef = useRef<(() => void) | undefined>(undefined);
  const onProofChangeRef = useRef(onProofChange);
  const onStateChangeRef = useRef(onStateChange);

  useEffect(() => {
    onProofChangeRef.current = onProofChange;
    onStateChangeRef.current = onStateChange;
  }, [onProofChange, onStateChange]);

  useEffect(() => {
    onStateChangeRef.current?.(state);
  }, [state]);

  // Bound non-interactive startup/verification waiting so a stalled script or widget never locks submission forever.
  // Pauses automatically while the user is actively interacting with a checkbox, and invalidates the timed-out attempt
  // so late loader/widget callbacks cannot erase the timeout recovery UI.
  useEffect(() => {
    if (!siteKey || !pending || interactive || state !== "idle") return;
    const timer = setTimeout(() => {
      attemptRef.current += 1;
      warmAbortRef.current?.abort();
      warmAbortRef.current = null;
      removeWidgetRef.current?.();
      removeWidgetRef.current = undefined;
      onProofChangeRef.current("");
      setAttemptState({
        key: attemptKey,
        state: "error",
        interactive: false,
        notice: "Verification timed out. Try again.",
      });
      onStateChangeRef.current?.("error");
    }, startupTimeoutMs);
    return () => clearTimeout(timer);
  }, [attemptKey, siteKey, pending, interactive, state, startupTimeoutMs]);

  useEffect(() => {
    const container = containerRef.current;
    if (!siteKey || !container) return;
    let disposed = false;
    const attemptId = ++attemptRef.current;
    const isStale = () => disposed || attemptRef.current !== attemptId;

    const resetState = (nextState: AnonymousHumanCheckState, message: string) => {
      if (isStale()) return;
      warmAbortRef.current?.abort();
      warmAbortRef.current = null;
      onProofChangeRef.current("");
      setAttemptState({
        key: attemptKey,
        state: nextState,
        interactive: false,
        notice: message,
      });
      onStateChangeRef.current?.(nextState);
    };

    onStateChangeRef.current?.("idle");
    onProofChangeRef.current("");

    void loadTurnstileApi()
      .then((widget) => {
        if (isStale()) return;
        try {
          const id = widget.render(container, {
            sitekey: siteKey,
            action: ANONYMOUS_CREATION_TURNSTILE_ACTION,
            appearance: "interaction-only",
            size: "flexible",
            theme: "dark",
            "before-interactive-callback": () => {
              if (!isStale()) {
                setAttemptState((current) =>
                  current.key === attemptKey
                    ? { ...current, interactive: true }
                    : { key: attemptKey, state: "idle", interactive: true, notice: "" },
                );
              }
            },
            "after-interactive-callback": () => {
              if (!isStale()) {
                setAttemptState((current) =>
                  current.key === attemptKey
                    ? { ...current, interactive: false }
                    : { key: attemptKey, state: "idle", interactive: false, notice: "" },
                );
              }
            },
            callback: (rawToken: string) => {
              if (isStale()) return;
              setAttemptState({
                key: attemptKey,
                state: "warming",
                interactive: false,
                notice: "",
              });
              warmAbortRef.current?.abort();
              const controller = new AbortController();
              warmAbortRef.current = controller;
              void warmAnonymousHumanVerification(
                rawToken,
                AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
              )
                .then((result) => {
                  if (isStale() || controller.signal.aborted) return;
                  setAttemptState({
                    key: attemptKey,
                    state: "ready",
                    interactive: false,
                    notice: "",
                  });
                  onProofChangeRef.current(result.anonymousProof);
                })
                .catch((error: unknown) => {
                  if (isStale() || controller.signal.aborted) return;
                  onProofChangeRef.current("");
                  setAttemptState({
                    key: attemptKey,
                    state: "error",
                    interactive: false,
                    notice:
                      error instanceof Error && error.message
                        ? error.message
                        : "Human verification could not finish. Try again.",
                  });
                });
            },
            "expired-callback": () =>
              resetState("error", "Verification expired. Try again."),
            "timeout-callback": () =>
              resetState("error", "Verification timed out. Try again."),
            "error-callback": () =>
              resetState("error", "Verification failed. Try again."),
          });
          if (id) {
            removeWidgetRef.current = () => widget.remove(id);
          }
        } catch {
          resetState("unavailable", "Verification could not load. Try again.");
        }
      })
      .catch(() => {
        resetState("unavailable", "Verification could not load. Try again.");
      });

    return () => {
      disposed = true;
      attemptRef.current += 1;
      warmAbortRef.current?.abort();
      warmAbortRef.current = null;
      removeWidgetRef.current?.();
      removeWidgetRef.current = undefined;
    };
  }, [attemptKey, siteKey]);

  if (!siteKey) return null;

  const isError = state === "error" || state === "unavailable";
  const showInteractiveWidget = interactive;
  const showThinking = pending && !interactive && !isError;
  const displayMessage = notice || (interactive ? promptNotice : "") || "";
  const showCard = showInteractiveWidget || isError;

  return (
    <div
      data-anonymous-human-check={state}
      data-interactive={interactive || undefined}
      data-verifying={showThinking || undefined}
    >
      {showThinking && (
        <div
          role="status"
          aria-label="Verifying…"
          className="agent-creation-bubble flex w-fit items-center gap-1 rounded-2xl rounded-bl-sm border border-amber-100/15 bg-[#15111f]/90 px-4 py-3 shadow-[0_12px_32px_rgba(0,0,0,0.45)] backdrop-blur-xl"
        >
          {[0, 1, 2].map((dot) => (
            <span
              key={dot}
              aria-hidden="true"
              className="size-1.5 animate-pulse rounded-full bg-amber-100/70 motion-reduce:animate-none"
              style={{ animationDelay: `${dot * 180}ms` }}
            />
          ))}
        </div>
      )}
      <div
        className={
          showCard
            ? variant === "campaign"
              ? "space-y-2 rounded-2xl border border-amber-100/20 bg-[#120e1c]/95 p-3 shadow-[0_20px_50px_rgba(0,0,0,0.65)] backdrop-blur-xl"
              : "space-y-2 rounded-xl border border-amber-100/15 bg-[#15111f]/95 p-3 shadow-[0_16px_42px_rgba(0,0,0,0.6)] backdrop-blur-xl"
            : ""
        }
      >
        <div
          ref={containerRef}
          data-analytics-private
          className={
            showInteractiveWidget
              ? ""
              : "pointer-events-none h-0 overflow-hidden opacity-0"
          }
          aria-hidden={!showInteractiveWidget || undefined}
        />
        {displayMessage && (
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <p
              role={isError ? "alert" : "status"}
              className={isError ? "text-amber-200" : "text-white/75"}
            >
              {displayMessage}
            </p>
            {isError && (
              <button
                type="button"
                className="underline underline-offset-4 text-amber-100"
                onClick={() => {
                  onStateChangeRef.current?.("idle");
                  setChallenge((value) => value + 1);
                  onRetry?.();
                }}
              >
                Try again
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
