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
  const [state, setState] = useState<AnonymousHumanCheckState>("idle");
  const [interactive, setInteractive] = useState(false);
  const [notice, setNotice] = useState("");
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
      setState("error");
      setNotice("Verification timed out. Try again.");
      onStateChangeRef.current?.("error");
    }, startupTimeoutMs);
    return () => clearTimeout(timer);
  }, [siteKey, pending, interactive, state, challenge, resetKey, startupTimeoutMs]);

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
      setInteractive(false);
      setState(nextState);
      setNotice(message);
      onStateChangeRef.current?.(nextState);
    };

    // Reset synchronously for every new attempt (including resetKey retries) so parent state and startup timeouts always re-arm.
    setInteractive(false);
    setState("idle");
    setNotice("");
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
              if (!isStale()) setInteractive(true);
            },
            "after-interactive-callback": () => {
              if (!isStale()) setInteractive(false);
            },
            callback: (rawToken: string) => {
              if (isStale()) return;
              setInteractive(false);
              setNotice("");
              setState("warming");
              warmAbortRef.current?.abort();
              const controller = new AbortController();
              warmAbortRef.current = controller;
              void warmAnonymousHumanVerification(
                rawToken,
                AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
              )
                .then((result) => {
                  if (isStale() || controller.signal.aborted) return;
                  setState("ready");
                  setNotice("");
                  onProofChangeRef.current(result.anonymousProof);
                })
                .catch((error: unknown) => {
                  if (isStale() || controller.signal.aborted) return;
                  onProofChangeRef.current("");
                  setState("error");
                  setNotice(
                    error instanceof Error && error.message
                      ? error.message
                      : "Human verification could not finish. Try again.",
                  );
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
  }, [siteKey, challenge, resetKey]);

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
                  setState("idle");
                  setNotice("");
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
