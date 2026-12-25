"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CHARACTER_SPARKS,
  pickRandomSparks,
  type CharacterSpark,
} from "@/components/campaigns/character-sparks";
import {
  existingCreationDraftHref,
  findLatestRemoteCreationDraft,
  readExistingCreationDraftSummary,
  writeCampaignIdea,
  type ExistingCreationDraftSummary,
} from "@/components/campaigns/season-one-entry";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { apiFetch } from "@/lib/api";
import { useCreatorBarTransition } from "@/components/creator-bar-transition";
import styles from "./homepage.module.css";

const SPARK_COUNT = 6;
const INITIAL_SPARKS: readonly CharacterSpark[] = CHARACTER_SPARKS.slice(0, SPARK_COUNT);

const subscribeHydration = () => () => {};
const isClientHydrated = () => true;
const isServerHydrated = () => false;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function HomepageAiBar({
  onTransitionStart,
  onTransitionCancel,
}: {
  onTransitionStart?: () => void;
  onTransitionCancel?: () => void;
}) {
  const router = useRouter();
  const { startHandoff, cancelHandoff, isSourceHidden } = useCreatorBarTransition();
  const auth = useContext(InfluenceAuthContext);
  const authReady = auth ? auth.ready : true;
  const authenticated = auth ? auth.authenticated : false;
  const hydratedAccount = auth?.account ?? null;
  const accountId = hydratedAccount?.id ?? auth?.tokenClaims?.userId ?? null;
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    isClientHydrated,
    isServerHydrated,
  );

  const [idea, setIdea] = useState("");
  const [pendingIdea, setPendingIdea] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ideasOpen, setIdeasOpen] = useState(false);
  const [sparks, setSparks] = useState<readonly CharacterSpark[]>(INITIAL_SPARKS);
  const [remoteDraft, setRemoteDraft] = useState<{
    ownerId: string;
    summary: ExistingCreationDraftSummary;
  } | null>(null);

  const inFlight = useRef(false);
  const mountedRef = useRef(true);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const dockFlowRef = useRef<"sticky" | "static" | null>(null);
  const syncDockLayoutRef = useRef<() => void>(() => {});
  const shellRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const ideasDialogRef = useRef<HTMLDivElement>(null);
  const ideasTriggerRef = useRef<HTMLButtonElement>(null);
  const firstIdeaOptionRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (transitionTimerRef.current !== null) {
        clearTimeout(transitionTimerRef.current);
        transitionTimerRef.current = null;
      }
    };
  }, []);

  const localDraft =
    hydrated && authReady ? readExistingCreationDraftSummary(accountId) : null;

  // Inspect remote drafts only when the account is already hydrated (never wakes DB on anonymous visits).
  // Always bind fetched drafts to the requesting ownerId so switching accounts never leaks a prior user's draft.
  useEffect(() => {
    if (!authReady || !authenticated || !hydratedAccount || !accountId || localDraft) {
      return;
    }
    const requestedOwnerId = accountId;
    let active = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8_000);
    const { signal } = controller;
    void apiFetch<Array<{ scope: string; name: string; updatedAt: string }>>(
      "/api/agent-profiles/drafts",
      { signal },
    )
      .then(async (drafts) => {
        if (!active || !Array.isArray(drafts)) return;
        const summary = await findLatestRemoteCreationDraft(drafts, (scope) =>
          apiFetch<{ version: string; document: unknown } | null>(
            `/api/agent-profiles/drafts/${encodeURIComponent(scope)}`,
            { signal },
          ),
        );
        if (!active) return;
        setRemoteDraft(summary ? { ownerId: requestedOwnerId, summary } : null);
      })
      .catch(() => {
        // Non-blocking: clear any stale draft belonging to this owner and let visitor start fresh.
        if (active) {
          setRemoteDraft((current) => (current?.ownerId === requestedOwnerId ? null : current));
        }
      })
      .finally(() => {
        clearTimeout(timeoutId);
      });
    return () => {
      active = false;
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [accountId, authReady, authenticated, hydratedAccount, localDraft]);

  useEffect(() => {
    setSparks(pickRandomSparks(SPARK_COUNT));
  }, []);

  const shuffleSparks = useCallback(() => {
    setSparks((current) =>
      pickRandomSparks(SPARK_COUNT, new Set(current.map((item) => item.label))),
    );
  }, []);

  const closeIdeas = useCallback((restoreFocus: boolean) => {
    setIdeasOpen(false);
    if (restoreFocus) {
      ideasTriggerRef.current?.focus();
    }
  }, []);

  // Ensure a focused control inside the homepage stays visible above any fixed bottom occlusion
  // (the consent banner in static flow, or consent banner + sticky dock for below-the-fold links).
  const ensureElementAboveBottomOcclusion = useCallback(
    (el: HTMLElement | null, extraBottomOffset = 0) => {
      if (!el || typeof window === "undefined" || window.innerHeight <= 0) {
        return;
      }
      const rootStyle =
        typeof window.getComputedStyle === "function"
          ? window.getComputedStyle(document.documentElement)
          : null;
      const consentHeight =
        Number.parseFloat(rootStyle?.getPropertyValue("--consent-banner-height") ?? "0") || 0;
      const usableBottom = Math.max(0, window.innerHeight - consentHeight - extraBottomOffset);
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && (rect.bottom > usableBottom || rect.top < 0)) {
        const delta = rect.top < 0 ? rect.top - 12 : rect.bottom - usableBottom + 12;
        if (typeof window.scrollTo === "function") {
          window.scrollTo({ top: Math.max(0, (window.scrollY || 0) + delta), behavior: "auto" });
        }
      }
    },
    [],
  );

  const ensureStaticElementVisible = useCallback(
    (el: HTMLElement | null) => {
      if (dockFlowRef.current !== "static") return;
      ensureElementAboveBottomOcclusion(el, 0);
    },
    [ensureElementAboveBottomOcclusion],
  );

  // Focus first spark when Ideas popover opens (onFocus handles static-flow visibility); close on outside click or Escape.
  useEffect(() => {
    if (!ideasOpen) return;
    firstIdeaOptionRef.current?.focus();

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current && !popoverRef.current.contains(target)) {
        closeIdeas(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeIdeas(true);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current && !popoverRef.current.contains(target)) {
        closeIdeas(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [closeIdeas, ideasOpen]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (busy || !idea) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
    // Keep growing multiline input and its caret visible above a fixed consent banner in static flow (F-020).
    if (typeof document !== "undefined" && document.activeElement === el) {
      ensureStaticElementVisible(el);
    }
  }, [busy, ensureStaticElementVisible, idea]);

  const ownerMatchedRemoteDraft =
    authenticated && accountId && remoteDraft?.ownerId === accountId
      ? remoteDraft.summary
      : null;
  const existingDraft = localDraft ?? ownerMatchedRemoteDraft;

  // Publish the live sticky dock height (including optional draft pill, multiline composer growth,
  // error alert, and safe-area inset) onto the enclosing homepage container so the stage HUD keeps
  // playback controls and the Ideas popover strictly clear of the dock. When the viewport is too
  // short (<= 520px matching CSS @media, or insufficient height for HUD + dock + consent banner),
  // drop the dock into normal document flow (data-dock-flow="static") so controls and Ideas stay
  // reachable (F-008, F-012, F-013, F-014, F-015).
  useEffect(() => {
    const dockEl = dockRef.current;
    if (!dockEl) return;
    const host = (dockEl.closest("main") as HTMLElement | null) ?? dockEl.parentElement;
    if (!host) return;
    const prevScrollPaddingBottom =
      typeof document !== "undefined" ? document.documentElement.style.scrollPaddingBottom : "";
    let lastMeasuredDockHeight = 0;
    let lastPublishedDockHeight = "";
    let lastPublishedScrollPaddingBottom = "";
    let lastConsentBannerHeightRaw =
      typeof document !== "undefined"
        ? document.documentElement.style.getPropertyValue("--consent-banner-height")
        : "";
    let prevUsableBottom: number | null = null;
    let prevViewportWidth: number | null = null;

    const syncDockLayout = () => {
      if (typeof document !== "undefined") {
        lastConsentBannerHeightRaw =
          document.documentElement.style.getPropertyValue("--consent-banner-height");
      }
      let measured = Math.ceil(dockEl.getBoundingClientRect().height);
      const dialogEl = ideasDialogRef.current;
      if (
        dialogEl
        && typeof window !== "undefined"
        && typeof window.getComputedStyle === "function"
        && window.getComputedStyle(dialogEl).position !== "absolute"
      ) {
        measured = Math.max(0, measured - Math.ceil(dialogEl.getBoundingClientRect().height));
      }
      if (measured > 0) {
        lastMeasuredDockHeight = measured;
        const nextDockHeight = `${measured}px`;
        if (lastPublishedDockHeight !== nextDockHeight) {
          lastPublishedDockHeight = nextDockHeight;
          host.style.setProperty("--ai-dock-height", nextDockHeight);
        }
      }

      if (typeof window !== "undefined" && window.innerHeight > 0 && measured > 0) {
        const rootStyle =
          typeof window.getComputedStyle === "function"
            ? window.getComputedStyle(document.documentElement)
            : null;
        const consentRaw = rootStyle?.getPropertyValue("--consent-banner-height") ?? "0";
        const consentHeight = Number.parseFloat(consentRaw) || 0;
        const availAboveConsent = window.innerHeight - consentHeight;
        const usableBottom = Math.max(0, availAboveConsent);
        const viewportReflowed =
          (prevUsableBottom !== null && usableBottom < prevUsableBottom)
          || (prevViewportWidth !== null && window.innerWidth !== prevViewportWidth);
        prevUsableBottom = usableBottom;
        prevViewportWidth = window.innerWidth;
        const isCompact = window.innerWidth > 0 && window.innerWidth <= 720;
        const isStackedFooter = window.innerWidth > 0 && window.innerWidth <= 900;
        // <= 900px reserves 300px (matching CSS --stage-min-hud-h across both <= 720px and 721-900px
        // stacked-footer ranges) so worst-case square-avatar thinking bubbles clear the footer (F-019, F-026).
        const minHudNeeded = isStackedFooter ? 300 : 260;
        const hudGap = isCompact ? 8 : 12;
        // Align with the CSS @media (max-height: 520px) static-flow breakpoint (F-014).
        const fitsSticky =
          window.innerHeight > 520
          && availAboveConsent >= 69 + minHudNeeded + measured + hudGap;
        const prevFlow = dockFlowRef.current;
        const nextFlow: "sticky" | "static" = fitsSticky ? "sticky" : "static";
        dockFlowRef.current = nextFlow;

        if (typeof document !== "undefined") {
          const nextScrollPaddingBottom = `${consentHeight + (fitsSticky ? measured + 16 : 16)}px`;
          if (
            lastPublishedScrollPaddingBottom !== nextScrollPaddingBottom
            || document.documentElement.style.scrollPaddingBottom !== nextScrollPaddingBottom
          ) {
            lastPublishedScrollPaddingBottom = nextScrollPaddingBottom;
            document.documentElement.style.scrollPaddingBottom = nextScrollPaddingBottom;
          }
        }

        if (fitsSticky) {
          host.removeAttribute("data-dock-flow");
          // If viewport shrink, dock growth, or consent-banner change pushes the sticky dock over
          // an already-focused non-dock control inside <main>, restore its visibility (F-021).
          if (
            typeof document !== "undefined"
            && document.activeElement instanceof HTMLElement
            && host.contains(document.activeElement)
            && !dockEl.contains(document.activeElement)
          ) {
            ensureElementAboveBottomOcclusion(document.activeElement, measured);
          }
        } else {
          host.setAttribute("data-dock-flow", "static");
          // Restore scroll on an actual sticky -> static transition while a dock control holds focus,
          // or when usable viewport height shrinks (resize / consent banner) while already static (F-015, F-024).
          if (
            prevFlow !== "static"
            && typeof document !== "undefined"
            && document.activeElement instanceof HTMLElement
            && dockEl.contains(document.activeElement)
          ) {
            const focusedEl = document.activeElement;
            const dockRect = dockEl.getBoundingClientRect();
            const targetRect =
              dockRect.height <= usableBottom ? dockRect : focusedEl.getBoundingClientRect();
            if (targetRect.bottom > usableBottom || targetRect.top < 0) {
              const delta =
                targetRect.top < 0
                  ? targetRect.top - 12
                  : targetRect.bottom - usableBottom + 12;
              const targetTop = Math.max(0, (window.scrollY || 0) + delta);
              if (typeof window.scrollTo === "function") {
                window.scrollTo({ top: targetTop, behavior: "auto" });
              }
            }
          } else if (
            (prevFlow === "sticky" || viewportReflowed)
            && typeof document !== "undefined"
            && document.activeElement instanceof HTMLElement
            && host.contains(document.activeElement)
          ) {
            ensureElementAboveBottomOcclusion(document.activeElement, 0);
          }
        }
      }
    };

    // Keep keyboard-focused below-the-fold links inside <main> clear of the sticky dock overlay (F-021).
    const onHostFocusIn = (event: FocusEvent) => {
      if (dockFlowRef.current !== "sticky" || lastMeasuredDockHeight <= 0) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || dockEl.contains(target)) return;
      ensureElementAboveBottomOcclusion(target, lastMeasuredDockHeight);
    };
    host.addEventListener("focusin", onHostFocusIn);

    syncDockLayoutRef.current = syncDockLayout;
    syncDockLayout();
    const onResize = () => syncDockLayout();
    if (typeof window !== "undefined") {
      window.addEventListener("resize", onResize);
    }
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncDockLayout) : null;
    resizeObserver?.observe(dockEl);
    const onRootStyleMutation = () => {
      const nextConsentHeightRaw =
        typeof document !== "undefined"
          ? document.documentElement.style.getPropertyValue("--consent-banner-height")
          : "";
      if (nextConsentHeightRaw === lastConsentBannerHeightRaw) return;
      lastConsentBannerHeightRaw = nextConsentHeightRaw;
      syncDockLayout();
    };
    const consentObserver =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(onRootStyleMutation)
        : null;
    if (consentObserver && document.documentElement) {
      consentObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style"],
      });
    }
    return () => {
      syncDockLayoutRef.current = () => {};
      dockFlowRef.current = null;
      host.removeEventListener("focusin", onHostFocusIn);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onResize);
      }
      if (typeof document !== "undefined") {
        document.documentElement.style.scrollPaddingBottom = prevScrollPaddingBottom;
      }
      resizeObserver?.disconnect();
      consentObserver?.disconnect();
      host.style.removeProperty("--ai-dock-height");
      host.removeAttribute("data-dock-flow");
    };
  }, [ensureElementAboveBottomOcclusion]);

  // Re-measure when dock content changes without tearing down observers or resetting dockFlowRef (F-015).
  useEffect(() => {
    syncDockLayoutRef.current();
  }, [existingDraft, idea, error, busy, ideasOpen]);

  const proceedToCreator = useCallback(
    async (submittedText: string) => {
      if (inFlight.current || !mountedRef.current) return;
      inFlight.current = true;
      if (textareaRef.current) {
        textareaRef.current.style.height = "";
      }
      const handoffId = startHandoff(shellRef.current, {
        placeholder: "Opening…",
        targetPlaceholder: "Generating…",
      });
      setBusy(true);
      setPendingIdea(null);
      setIdeasOpen(false);
      setError("");
      onTransitionStart?.();
      try {
        if ((handoffId !== null || onTransitionStart) && !prefersReducedMotion()) {
          await new Promise<void>((resolve) => {
            transitionTimerRef.current = setTimeout(() => {
              transitionTimerRef.current = null;
              resolve();
            }, handoffId !== null ? 140 : 180);
          });
        }
        if (!mountedRef.current) {
          inFlight.current = false;
          cancelHandoff(handoffId);
          return;
        }
        const id = crypto.randomUUID();
        try {
          writeCampaignIdea(id, {
            text: submittedText,
            autoStart: true,
          });
        } catch {
          throw new Error("Could not save idea. Allow browser storage and try again.");
        }
        if (!mountedRef.current) {
          inFlight.current = false;
          cancelHandoff(handoffId);
          return;
        }
        router.push(`/agents/create?idea=${encodeURIComponent(id)}`);
      } catch (cause) {
        cancelHandoff(handoffId);
        if (!mountedRef.current) return;
        onTransitionCancel?.();
        setError(cause instanceof Error ? cause.message : "Could not open creator.");
        inFlight.current = false;
        setBusy(false);
      }
    },
    [cancelHandoff, onTransitionCancel, onTransitionStart, router, startHandoff],
  );

  useEffect(() => {
    if (pendingIdea === null || inFlight.current) return;
    if (!authReady) return;
    void proceedToCreator(pendingIdea);
  }, [authReady, pendingIdea, proceedToCreator]);

  async function start() {
    if (inFlight.current || pendingIdea !== null) return;
    const trimmed = idea.trim();
    if (!trimmed) {
      setError("Type an idea or tap Ideas.");
      textareaRef.current?.focus();
      return;
    }
    setError("");
    setIdeasOpen(false);
    if (!authReady) {
      setPendingIdea(trimmed);
      return;
    }
    await proceedToCreator(trimmed);
  }

  const waitingForAuth = pendingIdea !== null && !busy;
  const locked = busy || waitingForAuth;
  const submitLabel = busy
    ? "Opening creator…"
    : waitingForAuth
      ? "Opening…"
      : "Create contestant";

  return (
    <div
      ref={dockRef}
      className={styles.aiDockBand}
      onFocus={(event) => {
        if (event.target instanceof HTMLElement) {
          ensureStaticElementVisible(event.target);
        }
      }}
    >
      <form
        className={styles.aiDockForm}
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <div className={styles.aiDraftSlot}>
          {existingDraft && (
            <div className={styles.aiDraftRow} data-home-draft-pill>
              <Link
                href={existingCreationDraftHref(existingDraft)}
                className={styles.aiDraftPill}
              >
                Continue {existingDraft.name} <span aria-hidden="true">→</span>
              </Link>
            </div>
          )}
        </div>

        <div className={styles.aiComposerWrap} ref={popoverRef}>
          {ideasOpen && !locked && (
            <div
              ref={ideasDialogRef}
              role="dialog"
              aria-label="Character ideas"
              className={styles.ideasPopover}
            >
              <div className={styles.ideasPopoverHead}>
                <span>Ideas</span>
                <div className={styles.ideasPopoverActions}>
                  <button
                    type="button"
                    className={styles.ideasShuffle}
                    onClick={shuffleSparks}
                  >
                    <span aria-hidden="true">↻</span> Shuffle
                  </button>
                  <button
                    type="button"
                    className={styles.ideasClose}
                    aria-label="Close ideas"
                    onClick={() => closeIdeas(true)}
                  >
                    ×
                  </button>
                </div>
              </div>
              <div className={styles.ideasGrid}>
                {sparks.map((spark, index) => (
                  <button
                    key={spark.label}
                    ref={index === 0 ? firstIdeaOptionRef : undefined}
                    type="button"
                    className={styles.ideaOption}
                    aria-pressed={idea === spark.prompt}
                    disabled={locked}
                    onClick={() => {
                      if (locked) return;
                      setIdea(spark.prompt);
                      setError("");
                      setIdeasOpen(false);
                      textareaRef.current?.focus();
                    }}
                  >
                    <strong>{spark.label}</strong>
                    <span>{spark.prompt}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div
            ref={shellRef}
            className={styles.aiDockShell}
            data-busy={locked || undefined}
            data-handoff-hidden={isSourceHidden || undefined}
          >
            <button
              ref={ideasTriggerRef}
              type="button"
              className={styles.ideasTrigger}
              aria-expanded={ideasOpen}
              aria-haspopup="dialog"
              aria-label="Ideas"
              data-active={ideasOpen || undefined}
              disabled={locked}
              onClick={() => setIdeasOpen((open) => !open)}
            >
              <span aria-hidden="true">✦</span>
              <span>Ideas</span>
            </button>

            <textarea
              ref={textareaRef}
              id="home-character-idea"
              aria-label="Make your contestant"
              rows={1}
              maxLength={1200}
              disabled={locked}
              value={busy ? "" : idea}
              onChange={(event) => setIdea(event.target.value)}
              onInput={(event) => setIdea(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void start();
                }
              }}
              placeholder={busy ? "Opening…" : "Make your contestant…"}
              className={styles.aiDockInput}
            />

            <button
              type="submit"
              className={styles.aiDockSubmit}
              aria-label={submitLabel}
              title={submitLabel}
              aria-busy={locked}
              disabled={locked}
            >
              {locked ? (
                <span className={styles.aiDockSpinner} aria-hidden="true" />
              ) : (
                <svg
                  aria-hidden="true"
                  width="17"
                  height="17"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 19V5m-6 6 6-6 6 6" />
                </svg>
              )}
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className={styles.aiDockError}>
            <span>{error}</span>
            <Link href="/agents/create">Open creator →</Link>
          </div>
        )}
      </form>
    </div>
  );
}
