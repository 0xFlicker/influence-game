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
  extractCreationDraftSummary,
  readExistingCreationDraftSummary,
  writeCampaignIdea,
  type ExistingCreationDraftSummary,
} from "@/components/campaigns/season-one-entry";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { apiFetch } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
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
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ideasOpen, setIdeasOpen] = useState(false);
  const [sparks, setSparks] = useState<readonly CharacterSpark[]>(INITIAL_SPARKS);
  const [humanProof, setHumanProof] = useState("");
  const [humanCheckState, setHumanCheckState] =
    useState<AnonymousHumanCheckState>("idle");
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const [remoteDraft, setRemoteDraft] =
    useState<ExistingCreationDraftSummary | null>(null);

  const inFlight = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const localDraft =
    hydrated && authReady ? readExistingCreationDraftSummary(accountId) : null;

  // Inspect remote drafts only when the account is already hydrated (never wakes DB on anonymous visits).
  useEffect(() => {
    if (!authReady || !authenticated || !hydratedAccount || localDraft) return;
    let active = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    void apiFetch<Array<{ scope: string; name: string; updatedAt: string }>>(
      "/api/agent-profiles/drafts",
      { signal },
    )
      .then(async (drafts) => {
        if (!active || !Array.isArray(drafts)) return;
        const creationDrafts = drafts
          .filter((item) => typeof item?.scope === "string" && item.scope.startsWith("create"))
          .sort((a, b) => Date.parse(b.updatedAt || "0") - Date.parse(a.updatedAt || "0"));
        const latest = creationDrafts[0];
        if (!latest) {
          setRemoteDraft(null);
          return;
        }
        const detail = await apiFetch<{ version: string; document: unknown } | null>(
          `/api/agent-profiles/drafts/${encodeURIComponent(latest.scope)}`,
          { signal },
        );
        if (!active) return;
        setRemoteDraft(
          detail ? extractCreationDraftSummary(detail.document, latest.scope) : null,
        );
      })
      .catch(() => {
        // Non-blocking: visitors can always start a new contestant.
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [authReady, authenticated, hydratedAccount, localDraft]);

  useEffect(() => {
    setSparks(pickRandomSparks(SPARK_COUNT));
  }, []);

  const shuffleSparks = useCallback(() => {
    setSparks((current) =>
      pickRandomSparks(SPARK_COUNT, new Set(current.map((item) => item.label))),
    );
  }, []);

  useEffect(() => {
    if (!ideasOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current && !popoverRef.current.contains(target)) {
        setIdeasOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIdeasOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [ideasOpen]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!idea) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [idea]);

  const existingDraft = localDraft ?? (authenticated ? remoteDraft : null);

  const proceedToCreator = useCallback(
    async (proof?: string) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setPendingSubmit(false);
      setIdeasOpen(false);
      setError("");
      onTransitionStart?.();
      try {
        if (onTransitionStart && !prefersReducedMotion()) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 180);
          });
        }
        const id = crypto.randomUUID();
        try {
          writeCampaignIdea(id, {
            text: idea.trim(),
            autoStart: true,
            ...(proof ? { turnstileToken: proof } : {}),
          });
        } catch {
          throw new Error("Could not save idea. Allow browser storage and try again.");
        }
        router.push(`/agents/create?idea=${encodeURIComponent(id)}`);
      } catch (cause) {
        onTransitionCancel?.();
        setError(cause instanceof Error ? cause.message : "Could not open creator.");
        inFlight.current = false;
        setBusy(false);
      }
    },
    [idea, onTransitionCancel, onTransitionStart, router],
  );

  useEffect(() => {
    if (!pendingSubmit || inFlight.current) return;
    if (!authReady) return;
    if (authenticated || !siteKey) {
      void proceedToCreator();
      return;
    }
    if (humanProof) {
      void proceedToCreator(humanProof);
      return;
    }
    if (humanCheckState === "error" || humanCheckState === "unavailable") {
      setPendingSubmit(false);
    }
  }, [
    authReady,
    authenticated,
    humanCheckState,
    humanProof,
    pendingSubmit,
    proceedToCreator,
    siteKey,
  ]);

  async function start() {
    if (inFlight.current) return;
    if (!idea.trim()) {
      setError("Type an idea or tap Ideas.");
      textareaRef.current?.focus();
      return;
    }
    setError("");
    if (!authReady) {
      setPendingSubmit(true);
      return;
    }
    if (!authenticated && siteKey) {
      if (!humanProof) {
        setPendingSubmit(true);
        return;
      }
      await proceedToCreator(humanProof);
      return;
    }
    await proceedToCreator();
  }

  const waitingForCheck = pendingSubmit && !busy;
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

        {needsHumanCheck && (
          <AnonymousHumanCheck
            variant="campaign"
            promptNotice={promptNotice}
            onProofChange={setHumanProof}
            onStateChange={setHumanCheckState}
          />
        )}

        <div className={styles.aiComposerWrap} ref={popoverRef}>
          {ideasOpen && (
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
                    onClick={() => setIdeasOpen(false)}
                  >
                    ×
                  </button>
                </div>
              </div>
              <div className={styles.ideasGrid}>
                {sparks.map((spark) => (
                  <button
                    key={spark.label}
                    type="button"
                    className={styles.ideaOption}
                    aria-pressed={idea === spark.prompt}
                    onClick={() => {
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

          <div className={styles.aiDockShell} data-busy={busy || waitingForCheck || undefined}>
            <button
              type="button"
              className={styles.ideasTrigger}
              aria-expanded={ideasOpen}
              aria-haspopup="dialog"
              aria-label="Ideas"
              data-active={ideasOpen || undefined}
              disabled={busy || waitingForCheck}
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
              disabled={busy || waitingForCheck}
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
              aria-busy={busy || waitingForCheck}
              disabled={busy || waitingForCheck}
            >
              {busy || waitingForCheck ? (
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
