"use client";

import { useEffect, useRef, useState } from "react";
import { warmAnonymousHumanVerification } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { loadTurnstileApi } from "@/lib/turnstile-loader";

export const ANONYMOUS_CREATION_TURNSTILE_ACTION = "house_anonymous_create";

export type AnonymousHumanCheckState =
  | "idle"
  | "warming"
  | "ready"
  | "error"
  | "unavailable";

export function AnonymousHumanCheck({
  resetKey = 0,
  promptNotice,
  variant = "campaign",
  onProofChange,
  onStateChange,
}: {
  resetKey?: number;
  promptNotice?: string;
  variant?: "campaign" | "creator";
  onProofChange: (proof: string) => void;
  onStateChange?: (state: AnonymousHumanCheckState) => void;
}) {
  const { TURNSTILE_SITE_KEY: siteKey } = useRuntimeConfig();
  const [challenge, setChallenge] = useState(0);
  const [state, setState] = useState<AnonymousHumanCheckState>("idle");
  const [interactive, setInteractive] = useState(false);
  const [notice, setNotice] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const warmAbortRef = useRef<AbortController | null>(null);
  const onProofChangeRef = useRef(onProofChange);
  const onStateChangeRef = useRef(onStateChange);

  useEffect(() => {
    onProofChangeRef.current = onProofChange;
    onStateChangeRef.current = onStateChange;
  }, [onProofChange, onStateChange]);

  useEffect(() => {
    onStateChangeRef.current?.(state);
  }, [state]);

  useEffect(() => {
    const container = containerRef.current;
    if (!siteKey || !container) return;
    let disposed = false;
    let removeWidget: (() => void) | undefined;

    const resetState = (nextState: AnonymousHumanCheckState, message: string) => {
      if (disposed) return;
      warmAbortRef.current?.abort();
      warmAbortRef.current = null;
      onProofChangeRef.current("");
      setInteractive(false);
      setState(nextState);
      setNotice(message);
    };

    onProofChangeRef.current("");

    void loadTurnstileApi()
      .then((widget) => {
        if (disposed) return;
        setInteractive(false);
        setState("idle");
        setNotice("");
        try {
          const id = widget.render(container, {
            sitekey: siteKey,
            action: ANONYMOUS_CREATION_TURNSTILE_ACTION,
            appearance: "interaction-only",
            size: "flexible",
            theme: "dark",
            "before-interactive-callback": () => {
              if (!disposed) setInteractive(true);
            },
            "after-interactive-callback": () => {
              if (!disposed) setInteractive(false);
            },
            callback: (rawToken: string) => {
              if (disposed) return;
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
                  if (disposed || controller.signal.aborted) return;
                  setState("ready");
                  setNotice("");
                  onProofChangeRef.current(result.anonymousProof);
                })
                .catch((error: unknown) => {
                  if (disposed || controller.signal.aborted) return;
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
          if (id) removeWidget = () => widget.remove(id);
        } catch {
          resetState("unavailable", "Verification could not load. Try again.");
        }
      })
      .catch(() => {
        resetState("unavailable", "Verification could not load. Try again.");
      });

    return () => {
      disposed = true;
      warmAbortRef.current?.abort();
      warmAbortRef.current = null;
      removeWidget?.();
    };
  }, [siteKey, challenge, resetKey]);

  if (!siteKey) return null;

  const displayMessage = notice || promptNotice || "";
  const isError = state === "error" || state === "unavailable";
  const showChrome = interactive || Boolean(displayMessage);

  return (
    <div
      className={
        !showChrome
          ? ""
          : variant === "campaign"
            ? "mb-3.5 mt-3 space-y-2"
            : "space-y-2 rounded-xl border border-amber-100/15 bg-[#15111f]/75 p-3"
      }
      data-anonymous-human-check={state}
    >
      <div ref={containerRef} data-analytics-private />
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
                setChallenge((value) => value + 1);
              }}
            >
              Try again
            </button>
          )}
        </div>
      )}
    </div>
  );
}
