"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isSignupCampaignLinkCode } from "@influence/engine/house-share-target";
import { HouseWakeEmblem } from "@/components/cold-start/house-cold-start";
import { providerAuthFetch, warmSignupHumanVerification } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { installSignupPrompt, registerCampaignRedemption, type SignupStep } from "@/lib/signup-verification";
import { SignupAvailabilityNotice, useSignupAvailability } from "./signup-availability";

type Turnstile = {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
};
type Prompt = {
  id: number;
  step: SignupStep;
  resolve: (token?: string) => void;
  reject: (reason: Error) => void;
};
const cancellation = () => new Error("Signup verification was cancelled.");

type Outlet = "inline" | "modal" | "invite";
const SignupPresentationContext = createContext<{
  active: boolean;
  showing: Outlet | undefined;
  setOutlet: (outlet: Outlet, element: HTMLDivElement | null) => void;
  cancel: () => void;
} | null>(null);

export function useSignupPromptOutlet(outlet: Outlet) {
  const context = useContext(SignupPresentationContext);
  const setOutlet = context?.setOutlet;
  const ref = useCallback((element: HTMLDivElement | null) => {
    setOutlet?.(outlet, element);
  }, [outlet, setOutlet]);
  return { outletRef: ref, active: context?.active ?? false, showing: context?.showing === outlet, cancel: context?.cancel };
}

export function SignupAdmission({ children }: { children: ReactNode }) {
  const { TURNSTILE_SITE_KEY: siteKey } = useRuntimeConfig();
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [outlets, setOutlets] = useState<Partial<Record<Outlet, HTMLDivElement | null>>>({});
  const active = useRef<Prompt | null>(null);
  const sequence = useRef(0);
  const setOutlet = useCallback((outlet: Outlet, element: HTMLDivElement | null) => {
    setOutlets(previous => previous[outlet] === element ? previous : { ...previous, [outlet]: element });
  }, []);
  const cancel = useCallback(() => {
    active.current?.reject(cancellation());
    active.current = null;
    setPrompt(null);
  }, []);

  useEffect(() => {
    const uninstall = installSignupPrompt(step => new Promise((resolve, reject) => {
      active.current?.reject(cancellation());
      const request = { id: ++sequence.current, resolve, reject, step };
      active.current = request;
      setPrompt(request);
    }));
    return () => { uninstall(); active.current?.reject(cancellation()); active.current = null; };
  }, []);

  useEffect(() => {
    const prefix = "#signup_campaign=";
    const code = location.hash.startsWith(prefix) ? location.hash.slice(prefix.length) : undefined;
    if (!isSignupCampaignLinkCode(code)) return;
    history.replaceState(history.state, "", location.pathname + location.search);
    registerCampaignRedemption(providerAuthFetch("/api/auth/signup-campaign/session", {
      method: "POST", credentials: "include", signal: AbortSignal.timeout(45_000), body: JSON.stringify({ code }),
    }));
  }, []);

  const outlet = outlets.invite ? "invite" : outlets.modal ? "modal" : outlets.inline ? "inline" : undefined;
  function finish(token?: string) {
    const request = active.current;
    if (!request || request.id !== prompt?.id) return;
    active.current = null;
    setPrompt(null);
    request.resolve(token);
  }
  return (
    <SignupPresentationContext.Provider value={{ active: Boolean(prompt), showing: prompt ? outlet : undefined, setOutlet, cancel }}>
      {children}
      {prompt && <SignupPrompt key={prompt.id} step={prompt.step} siteKey={siteKey}
        cancel={cancel} finish={finish} target={outlet ? outlets[outlet] : null}
        showSignIn={!outlet || outlet === "invite"} />}
    </SignupPresentationContext.Provider>
  );
}

function SignupPrompt({ step, siteKey, cancel, finish, target, showSignIn }: {
  step: SignupStep; siteKey?: string; cancel: () => void; finish: (token?: string) => void;
  target?: HTMLDivElement | null;
  showSignIn: boolean;
}) {
  const availability = useSignupAvailability(step.kind === "availability" ? step.nextAvailableAt : undefined);
  const [serverNotice, setServerNotice] = useState(step.kind === "verification" ? step.notice ?? "" : "");
  const [widgetNotice, setWidgetNotice] = useState("");
  const notice = widgetNotice || serverNotice;
  const [challenge, setChallenge] = useState(0);
  const [token, setToken] = useState("");
  const [warmState, setWarmState] = useState<"idle" | "warming" | "ready">("idle");
  const [warmedDbState, setWarmedDbState] = useState<"warm" | "waking" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const warmPromiseRef = useRef<Promise<string> | null>(null);
  const warmAbortRef = useRef<AbortController | null>(null);
  const element = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const available = availability.status?.available ?? false;
  const verify = available && step.kind === "verification";
  const title = verify ? "Verify to create your account" : "Signup availability";

  useEffect(() => {
    if (available && step.kind === "availability") finish();
  }, [available, finish, step.kind]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const standalone = dialog.current;
    standalone?.showModal();
    heading.current?.focus();
    return () => {
      standalone?.close();
      window.requestAnimationFrame(() => {
        if (previous?.isConnected && !previous.closest("[hidden]")) previous.focus();
      });
    };
  }, [target]);

  useEffect(() => {
    const container = element.current;
    if (!verify || !siteKey || !container) return;
    const turnstileWindow = window as Window & { turnstile?: Turnstile };
    let disposed = false;
    let removeWidget: (() => void) | undefined;
    let script: HTMLScriptElement | undefined;
    function unavailable() {
      if (!disposed) setWidgetNotice("Verification could not load. Try again.");
    }

    const showWidget = (widget: Turnstile | undefined) => {
      if (disposed) return;
      if (!widget) {
        unavailable();
        return;
      }
      const reset = (message: string) => {
        if (disposed) return;
        warmAbortRef.current?.abort();
        warmAbortRef.current = null;
        warmPromiseRef.current = null;
        setToken("");
        setWarmState("idle");
        setWarmedDbState(null);
        setSubmitting(false);
        setWidgetNotice(message);
      };
      try {
        const id = widget.render(container, {
          sitekey: siteKey, action: "house_signup", size: "flexible", theme: "dark",
          callback: (value: string) => {
            if (disposed) return;
            setToken(value);
            // Only clear transient widget errors when Turnstile resolves; preserve
            // server-returned retry notices (e.g., 503) until the user submits or retries.
            setWidgetNotice("");
            setWarmState("warming");
            setWarmedDbState(null);
            warmAbortRef.current?.abort();
            const controller = new AbortController();
            warmAbortRef.current = controller;
            const request = warmSignupHumanVerification(
              value,
              AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
            )
              .then((result) => {
                if (!disposed && !controller.signal.aborted) {
                  setToken(result.signupProof);
                  setWarmState("ready");
                  setWarmedDbState(result.db);
                }
                return result.signupProof;
              })
              .catch((error: unknown) => {
                if (!disposed && !controller.signal.aborted) {
                  setToken("");
                  setWarmState("idle");
                  setWarmedDbState(null);
                  setSubmitting(false);
                  setWidgetNotice(
                    error instanceof Error && error.message
                      ? error.message
                      : "Human verification could not finish. Try again.",
                  );
                }
                throw error;
              });
            // Prevent unhandled rejections if the user cancels before clicking Create account.
            void request.catch(() => {});
            warmPromiseRef.current = request;
          },
          "expired-callback": () => reset("Verification expired. Try again."),
          "timeout-callback": () => reset("Verification timed out. Try again."),
          "error-callback": () => reset("Verification failed. Try again."),
        });
        if (id) removeWidget = () => widget.remove(id);
      } catch {
        unavailable();
      }
    };

    if (turnstileWindow.turnstile) {
      queueMicrotask(() => showWidget(turnstileWindow.turnstile));
    } else {
      script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.onload = () => showWidget(turnstileWindow.turnstile);
      script.onerror = unavailable;
      document.head.appendChild(script);
    }
    return () => {
      disposed = true;
      warmAbortRef.current?.abort();
      warmAbortRef.current = null;
      warmPromiseRef.current = null;
      removeWidget?.();
      if (script) {
        script.onload = script.onerror = null;
        script.remove();
      }
    };
  }, [verify, siteKey, challenge, target]);

  async function submitVerification() {
    if (!token || submitting) return;
    setServerNotice("");
    setWidgetNotice("");
    setSubmitting(true);
    try {
      const proof = warmPromiseRef.current ? await warmPromiseRef.current : token;
      finish(proof);
    } catch {
      setSubmitting(false);
    }
  }

  const content = (
    <section aria-labelledby={headingId} className="influence-copy space-y-4 text-sm">
      <div className="space-y-1">
        <h2 id={headingId} ref={heading} tabIndex={-1} className="influence-section-title text-lg font-semibold text-amber-50 outline-none">{title}</h2>
        {verify && (
          <p className="text-xs leading-5 text-white/65">
            Complete the quick security check below to finish creating your account.
          </p>
        )}
      </div>
      {!available && <SignupAvailabilityNotice {...availability} />}
      {verify && siteKey && (
        <div className="flex min-h-[4.5rem] items-center justify-center rounded-xl border border-amber-200/15 bg-black/30 px-2 py-1">
          <div ref={element} data-analytics-private className="w-full" />
        </div>
      )}
      {verify && !siteKey && <p role="alert" className="rounded-lg border border-red-400/30 bg-red-950/35 px-3 py-2 text-xs text-red-200">Human verification is temporarily unavailable.</p>}
      {notice && <p role="alert" className="rounded-lg border border-red-400/30 bg-red-950/35 px-3 py-2 text-xs text-red-200">{notice}</p>}
      <div className="space-y-2.5">
        {verify && (
          <button
            type="button"
            disabled={!token || submitting}
            onClick={() => void submitVerification()}
            className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm font-medium"
          >
            {submitting ? "Creating account…" : warmState === "warming" ? "Verifying…" : "Create account"}
          </button>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            {verify && notice && <button type="button" className="influence-link min-h-10 py-1.5 text-sm" onClick={() => {
              warmAbortRef.current?.abort();
              warmAbortRef.current = null;
              warmPromiseRef.current = null;
              setToken("");
              setWarmState("idle");
              setWarmedDbState(null);
              setSubmitting(false);
              setServerNotice("");
              setWidgetNotice("");
              setChallenge(value => value + 1);
            }}>Try again</button>}
            <button type="button" className="influence-link min-h-10 py-1.5 text-sm" onClick={cancel}>Cancel</button>
          </div>
          {showSignIn && <a href="/sign-in" className="influence-link inline-flex min-h-10 items-center text-sm" onClick={cancel}>Sign in</a>}
        </div>
      </div>
      {verify && (
        <div className="min-h-[3.25rem]">
          {warmedDbState === "waking" && (
            <div role="status" aria-live="polite" className="flex items-center gap-2.5 rounded-lg border border-amber-300/25 bg-amber-950/20 px-3 py-2 text-xs text-amber-100">
              <HouseWakeEmblem size="sm" stage="waking" />
              <span>Verified — waking The House in the background so your account is ready.</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
  if (target) return createPortal(content, target);

  return (
    <dialog ref={dialog} aria-label={title}
      className="house-auth-panel house-scrollbar fixed inset-0 m-auto max-h-[calc(100dvh-1.5rem)] w-[min(28.5rem,calc(100%-1.5rem))] overflow-y-auto rounded-3xl p-5 text-white shadow-2xl backdrop:bg-black/75 sm:p-7"
      onCancel={event => { event.preventDefault(); cancel(); }}>
      {content}
    </dialog>
  );
}
