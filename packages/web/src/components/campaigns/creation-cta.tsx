"use client";
import Link from "next/link";
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "next/navigation";
import {
  AnonymousHumanCheck,
  type AnonymousHumanCheckState,
} from "@/components/anonymous-human-check";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { apiFetch, listSeasons } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { useCreatorBarTransition } from "@/components/creator-bar-transition";
import {
  existingCreationDraftHref,
  findLatestRemoteCreationDraft,
  readExistingCreationDraftSummary,
  seasonOneCreationHref,
  seasonOneHref,
  writeCampaignIdea,
  type ExistingCreationDraftSummary,
} from "./season-one-entry";
import {
  CHARACTER_SPARKS,
  pickRandomSparks,
  type CharacterSpark,
} from "./character-sparks";
import s from "./campaign.module.css";

const DOCK_SPARK_COUNT = 6;
const INITIAL_SPARKS: readonly CharacterSpark[] = CHARACTER_SPARKS.slice(
  0,
  DOCK_SPARK_COUNT,
);

const subscribeHydration = () => () => {};
const isClientHydrated = () => true;
const isServerHydrated = () => false;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function CreationCta({
  composer = false,
  dock = false,
  onTransitionStart,
  onTransitionCancel,
}: {
  composer?: boolean;
  dock?: boolean;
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
  const { TURNSTILE_SITE_KEY: siteKey, SEASON_ONE_SLUG: configuredSeasonSlug } =
    useRuntimeConfig();
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    isClientHydrated,
    isServerHydrated,
  );
  const needsHumanCheck =
    composer && authReady && !authenticated && Boolean(siteKey);

  const [idea, setIdea] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ideasOpen, setIdeasOpen] = useState(false);
  const [sparks, setSparks] = useState<readonly CharacterSpark[]>(INITIAL_SPARKS);
  const [humanProof, setHumanProof] = useState("");
  const [humanCheckState, setHumanCheckState] =
    useState<AnonymousHumanCheckState>("idle");
  const [humanCheckRequested, setHumanCheckRequested] = useState(false);
  const [humanCheckResetKey, setHumanCheckResetKey] = useState(0);
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const [remoteDraft, setRemoteDraft] =
    useState<ExistingCreationDraftSummary | null>(null);
  const inFlight = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const localDraft =
    composer && hydrated && authReady
      ? readExistingCreationDraftSummary(accountId)
      : null;

  // Only inspect remote server drafts when the account is already hydrated,
  // avoiding a cold database wake on passive marketing visits.
  useEffect(() => {
    if (!composer || !authReady || !authenticated || !hydratedAccount || localDraft) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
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
        setRemoteDraft(summary);
      })
      .catch(() => {
        // Non-blocking: visitors can still start a new character immediately.
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [composer, authReady, authenticated, hydratedAccount, localDraft]);

  // Randomize starter sparks on the client so visitors see fresh ideas every session.
  useEffect(() => {
    if (!composer) return;
    setSparks(pickRandomSparks(DOCK_SPARK_COUNT));
  }, [composer]);

  const shuffleSparks = useCallback(() => {
    setSparks((current) =>
      pickRandomSparks(
        DOCK_SPARK_COUNT,
        new Set(current.map((item) => item.label)),
      ),
    );
  }, []);

  // Close the Ideas popover on outside click or Escape.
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

  // Keep dock textarea height synced smoothly to content while staying single-row when empty or opening.
  useEffect(() => {
    if (!dock) return;
    const el = textareaRef.current;
    if (!el) return;
    if (busy || !idea) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [busy, dock, idea]);

  const existingDraft = localDraft ?? (authenticated ? remoteDraft : null);

  const proceedToCreator = useCallback(
    async (proof?: string) => {
      if (inFlight.current) return;
      inFlight.current = true;
      if (dock && textareaRef.current) {
        textareaRef.current.style.height = "";
      }
      const handoffId =
        composer && dock
          ? startHandoff(shellRef.current, {
              placeholder: "Opening…",
              targetPlaceholder: "Generating…",
            })
          : null;
      setBusy(true);
      setPendingSubmit(false);
      setHumanCheckRequested(false);
      setIdeasOpen(false);
      setError("");
      onTransitionStart?.();
      const transitionDelay =
        dock && (handoffId !== null || onTransitionStart) && !prefersReducedMotion()
          ? new Promise<void>((resolve) => {
            setTimeout(resolve, handoffId !== null ? 160 : 220);
          })
          : Promise.resolve();
      try {
        const [seasons] = await Promise.all([listSeasons(), transitionDelay]);
        let href = seasonOneCreationHref(
          seasons,
          Date.now(),
          configuredSeasonSlug,
        );
        if (composer) {
          const id = crypto.randomUUID();
          try {
            writeCampaignIdea(id, {
              text: idea.trim(),
              autoStart: true,
              ...(proof ? { turnstileToken: proof } : {}),
            });
          } catch {
            throw new Error(
              "Your browser could not save the idea. Allow browser storage and try again; your text is still here.",
            );
          }
          href += `&idea=${id}`;
        }
        router.push(href);
      } catch (cause) {
        cancelHandoff(handoffId);
        onTransitionCancel?.();
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not open the creator. Please try again.",
        );
        inFlight.current = false;
        setBusy(false);
      }
    },
    [
      cancelHandoff,
      composer,
      configuredSeasonSlug,
      dock,
      idea,
      onTransitionCancel,
      onTransitionStart,
      router,
      startHandoff,
    ],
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
    if (!humanCheckRequested) {
      setHumanCheckRequested(true);
      return;
    }
    if (humanCheckState === "error" || humanCheckState === "unavailable") {
      setPendingSubmit(false);
    }
  }, [
    authReady,
    authenticated,
    humanCheckRequested,
    humanCheckState,
    humanProof,
    pendingSubmit,
    proceedToCreator,
    siteKey,
  ]);

  async function start() {
    if (inFlight.current || pendingSubmit) return;
    if (composer && !idea.trim()) {
      setError("Describe an idea or pick one from Ideas to get started.");
      textareaRef.current?.focus();
      return;
    }
    setError("");
    setIdeasOpen(false);
    if (composer) {
      if (!authReady) {
        setPendingSubmit(true);
        return;
      }
      if (!authenticated && siteKey) {
        if (!humanProof) {
          if (humanCheckState === "error" || humanCheckState === "unavailable") {
            setHumanCheckState("idle");
            setHumanCheckResetKey((value) => value + 1);
          }
          setHumanCheckRequested(true);
          setPendingSubmit(true);
          return;
        }
        await proceedToCreator(humanProof);
        return;
      }
    }
    await proceedToCreator();
  }

  const waitingForCheck = pendingSubmit && !busy;
  const showHumanCheck =
    needsHumanCheck && !busy && !ideasOpen && (waitingForCheck || humanCheckRequested);
  const promptNotice =
    waitingForCheck && humanCheckState !== "warming"
      ? "Complete the quick human check to start creating."
      : undefined;

  if (composer && dock) {
    const submitLabel = busy
      ? "Opening creator…"
      : waitingForCheck
        ? "Verifying…"
        : "Start creating";

    return (
      <form
        className={s.dockForm}
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        {existingDraft && (
          <div className={s.draftCard} data-campaign-draft-card>
            <div className={s.draftBody}>
              <p className={s.draftEyebrow}>Draft in progress</p>
              <p className={s.draftTitle}>{existingDraft.name}</p>
              {existingDraft.preview && (
                <p className={s.draftPreview}>{existingDraft.preview}</p>
              )}
            </div>
            <Link
              href={existingCreationDraftHref(existingDraft)}
              className={s.draftContinue}
            >
              Continue {existingDraft.name} →
            </Link>
          </div>
        )}

        <div className={s.dockHeaderRow}>
          <label htmlFor="character-idea" className={s.dockPromptLabel}>
            {existingDraft ? "Or start someone new" : "Who do you have in mind?"}
          </label>
        </div>

        <div className={s.dockComposerWrap} ref={popoverRef}>
          {showHumanCheck && (
            <div className={s.humanCheckPopover}>
              <AnonymousHumanCheck
                variant="campaign"
                resetKey={humanCheckResetKey}
                promptNotice={promptNotice}
                onProofChange={setHumanProof}
                onStateChange={setHumanCheckState}
                onRetry={() => {
                  if (idea.trim()) setPendingSubmit(true);
                }}
              />
            </div>
          )}

          {ideasOpen && (
            <div
              role="dialog"
              aria-label="Character starter ideas"
              className={s.ideasPopover}
            >
              <div className={s.ideasPopoverHead}>
                <span>Pick a starting spark</span>
                <div className={s.ideasPopoverActions}>
                  <button
                    type="button"
                    className={s.ideasShuffle}
                    onClick={shuffleSparks}
                  >
                    <span aria-hidden="true">↻</span> Shuffle
                  </button>
                  <button
                    type="button"
                    className={s.ideasClose}
                    aria-label="Close ideas"
                    onClick={() => setIdeasOpen(false)}
                  >
                    ×
                  </button>
                </div>
              </div>
              <div className={s.ideasGrid}>
                {sparks.map((spark) => (
                  <button
                    key={spark.label}
                    type="button"
                    className={s.ideaOption}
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

          <div
            ref={shellRef}
            className={s.dockShell}
            data-busy={busy || waitingForCheck || undefined}
            data-handoff-hidden={isSourceHidden || undefined}
          >
            <button
              type="button"
              className={s.ideasTrigger}
              aria-expanded={ideasOpen}
              aria-haspopup="dialog"
              aria-label="Character ideas"
              data-active={ideasOpen || undefined}
              disabled={busy || waitingForCheck}
              onClick={() => {
                setIdeasOpen((open) => {
                  const next = !open;
                  if (next && !pendingSubmit) {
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
              id="character-idea"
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
              placeholder={
                busy
                  ? "Opening the creation hall…"
                  : "Describe your character…"
              }
              className={s.dockInput}
            />

            <button
              type="submit"
              className={s.dockSubmit}
              aria-label={submitLabel}
              title={submitLabel}
              aria-busy={busy || waitingForCheck}
              disabled={busy || waitingForCheck}
            >
              {busy || waitingForCheck ? (
                <span className={s.dockSpinner} aria-hidden="true" />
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
          <div role="alert" className={s.status}>
            <p>{error}</p>
            <Link href={seasonOneHref(configuredSeasonSlug)} className={s.textlink}>
              View Season 1
            </Link>
          </div>
        )}
      </form>
    );
  }

  return (
    <form
      className={s.dockForm}
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      {composer && existingDraft && (
        <div className={s.draftCard} data-campaign-draft-card>
          <div className={s.draftBody}>
            <p className={s.draftEyebrow}>Draft in progress</p>
            <p className={s.draftTitle}>{existingDraft.name}</p>
            {existingDraft.preview && (
              <p className={s.draftPreview}>{existingDraft.preview}</p>
            )}
          </div>
          <Link
            href={existingCreationDraftHref(existingDraft)}
            className={s.secondary}
          >
            Continue {existingDraft.name} →
          </Link>
        </div>
      )}
      {composer && (
        <div className={s.dockComposerWrap}>
          {showHumanCheck && (
            <div className={s.humanCheckPopover}>
              <AnonymousHumanCheck
                variant="campaign"
                resetKey={humanCheckResetKey}
                promptNotice={promptNotice}
                onProofChange={setHumanProof}
                onStateChange={setHumanCheckState}
                onRetry={() => {
                  if (idea.trim()) setPendingSubmit(true);
                }}
              />
            </div>
          )}
          <label htmlFor="character-idea">
            {existingDraft ? "Or start someone new" : "Who do you have in mind?"}
          </label>
          <textarea
            ref={textareaRef}
            id="character-idea"
            maxLength={1200}
            disabled={busy || waitingForCheck}
            value={idea}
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
            placeholder="A retired magician who treats every alliance like a misdirection…"
          />
          <div className={s.seeds}>
            {sparks.slice(0, 3).map((spark) => (
              <button
                key={spark.label}
                type="button"
                className={s.seed}
                aria-pressed={idea === spark.prompt}
                disabled={busy || waitingForCheck}
                onClick={() => {
                  if (busy || waitingForCheck) return;
                  setIdea(spark.prompt);
                  setError("");
                  setHumanCheckRequested(false);
                }}
              >
                {spark.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <button
        className={s.primary}
        disabled={busy || waitingForCheck}
        type="submit"
      >
        {busy
          ? "Opening creator…"
          : waitingForCheck
            ? "Verifying…"
            : composer
              ? "Start creating →"
              : "Create my contestant →"}
      </button>
      {composer && (
        <p className={`${s.micro} ${s.under}`}>
          Try up to 3 free turns. Create an account to generate their artwork.
        </p>
      )}
      {error && (
        <div role="alert" className={s.status}>
          <p>{error}</p>
          <Link href={seasonOneHref(configuredSeasonSlug)} className={s.textlink}>
            View Season 1
          </Link>
        </div>
      )}
    </form>
  );
}
