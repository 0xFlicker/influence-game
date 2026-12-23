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
  AnonymousHumanCheck,
  type AnonymousHumanCheckState,
} from "@/components/anonymous-human-check";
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
import { useRuntimeConfig } from "@/lib/runtime-config";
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
  const { TURNSTILE_SITE_KEY: siteKey } = useRuntimeConfig();
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    isClientHydrated,
    isServerHydrated,
  );
  const needsHumanCheck = authReady && !authenticated && Boolean(siteKey);

  const [idea, setIdea] = useState("");
  const [pendingIdea, setPendingIdea] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ideasOpen, setIdeasOpen] = useState(false);
  const [sparks, setSparks] = useState<readonly CharacterSpark[]>(INITIAL_SPARKS);
  const [humanProof, setHumanProof] = useState("");
  const [humanCheckState, setHumanCheckState] =
    useState<AnonymousHumanCheckState>("idle");
  const [humanCheckRequested, setHumanCheckRequested] = useState(false);
  const [humanCheckResetKey, setHumanCheckResetKey] = useState(0);
  const [remoteDraft, setRemoteDraft] = useState<{
    ownerId: string;
    summary: ExistingCreationDraftSummary;
  } | null>(null);

  const inFlight = useRef(false);
  const mountedRef = useRef(true);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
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

  // Focus first spark when Ideas popover opens; close on outside click or Escape.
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
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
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
  }, [busy, idea]);

  const ownerMatchedRemoteDraft =
    authenticated && accountId && remoteDraft?.ownerId === accountId
      ? remoteDraft.summary
      : null;
  const existingDraft = localDraft ?? ownerMatchedRemoteDraft;

  const proceedToCreator = useCallback(
    async (submittedText: string, proof?: string) => {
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
      setHumanCheckRequested(false);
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
            ...(proof ? { turnstileToken: proof } : {}),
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
    if (authenticated || !siteKey) {
      void proceedToCreator(pendingIdea);
      return;
    }
    if (humanProof) {
      void proceedToCreator(pendingIdea, humanProof);
      return;
    }
    if (!humanCheckRequested) {
      setHumanCheckRequested(true);
      return;
    }
    if (humanCheckState === "error" || humanCheckState === "unavailable") {
      setPendingIdea(null);
    }
  }, [
    authReady,
    authenticated,
    humanCheckRequested,
    humanCheckState,
    humanProof,
    pendingIdea,
    proceedToCreator,
    siteKey,
  ]);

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
    if (!authenticated && siteKey) {
      if (!humanProof) {
        if (humanCheckState === "error" || humanCheckState === "unavailable") {
          setHumanCheckState("idle");
          setHumanCheckResetKey((value) => value + 1);
        }
        setHumanCheckRequested(true);
        setPendingIdea(trimmed);
        return;
      }
      await proceedToCreator(trimmed, humanProof);
      return;
    }
    await proceedToCreator(trimmed);
  }

  const waitingForCheck = pendingIdea !== null && !busy;
  const showHumanCheck =
    needsHumanCheck && !busy && !ideasOpen && (waitingForCheck || humanCheckRequested);
  const locked = busy || waitingForCheck;
  const submitLabel = busy
    ? "Opening creator…"
    : waitingForCheck
      ? "Verifying…"
      : "Create contestant";
  const promptNotice =
    waitingForCheck && humanCheckState !== "warming"
      ? "Complete the quick human check."
      : undefined;

  return (
    <div className={styles.aiDockBand}>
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
          {showHumanCheck && (
            <div className={styles.humanCheckPopover}>
              <AnonymousHumanCheck
                variant="campaign"
                resetKey={humanCheckResetKey}
                promptNotice={promptNotice}
                onProofChange={setHumanProof}
                onStateChange={setHumanCheckState}
                onRetry={() => {
                  const trimmed = idea.trim();
                  if (trimmed) setPendingIdea(trimmed);
                }}
              />
            </div>
          )}

          {ideasOpen && !locked && (
            <div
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
              onClick={() => {
                setIdeasOpen((open) => {
                  const next = !open;
                  if (next && pendingIdea === null) {
                    setHumanCheckRequested(false);
                  }
                  return next;
                });
              }}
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
