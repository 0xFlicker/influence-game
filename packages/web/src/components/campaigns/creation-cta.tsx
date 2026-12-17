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
import {
  existingCreationDraftHref,
  extractCreationDraftSummary,
  readExistingCreationDraftSummary,
  seasonOneCreationHref,
  seasonOneHref,
  writeCampaignIdea,
  type ExistingCreationDraftSummary,
} from "./season-one-entry";
import s from "./campaign.module.css";

const seeds: ReadonlyArray<readonly [string, string]> = [
  [
    "Charming villain",
    "A charming villain who wants everyone to like them, especially the people they betray.",
  ],
  [
    "Loyal underdog",
    "A loyal underdog who notices everything, but refuses to abandon a friend.",
  ],
  [
    "Retired magician",
    "A retired magician who treats every alliance like a misdirection.",
  ],
  [
    "Suspicious detective",
    "A sharp-eyed detective who assumes every compliment hides a deal, yet craves one real ally.",
  ],
  [
    "Polite robot",
    "A vintage concierge android who serves tea with impeccable manners while quietly counting votes.",
  ],
  [
    "Reluctant diplomat",
    "A soft-spoken diplomat who hates betrayal — until the finale is two rounds away.",
  ],
];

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
        const creationDrafts = drafts
          .filter(
            (item) =>
              typeof item?.scope === "string" && item.scope.startsWith("create"),
          )
          .sort(
            (a, b) =>
              Date.parse(b.updatedAt || "0") - Date.parse(a.updatedAt || "0"),
          );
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
        // Non-blocking: visitors can still start a new character immediately.
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [composer, authReady, authenticated, hydratedAccount, localDraft]);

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

  // Keep dock textarea height synced smoothly to content while staying single-row when empty.
  useEffect(() => {
    if (!dock) return;
    const el = textareaRef.current;
    if (!el) return;
    if (!idea) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [dock, idea]);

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
      const transitionDelay =
        dock && onTransitionStart && !prefersReducedMotion()
          ? new Promise<void>((resolve) => {
            setTimeout(resolve, 220);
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
      composer,
      configuredSeasonSlug,
      dock,
      idea,
      onTransitionCancel,
      onTransitionStart,
      router,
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
    if (composer && !idea.trim()) {
      setError("Describe an idea or pick one from Ideas to get started.");
      textareaRef.current?.focus();
      return;
    }
    setError("");
    if (composer) {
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
    }
    await proceedToCreator();
  }

  const waitingForCheck = pendingSubmit && !busy;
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
          <span className={s.dockHint}>
            Up to 3 free turns · Account only for artwork
          </span>
        </div>

        {needsHumanCheck && (
          <AnonymousHumanCheck
            variant="campaign"
            promptNotice={promptNotice}
            onProofChange={setHumanProof}
            onStateChange={setHumanCheckState}
          />
        )}

        <div className={s.dockComposerWrap} ref={popoverRef}>
          {ideasOpen && (
            <div
              role="dialog"
              aria-label="Character starter ideas"
              className={s.ideasPopover}
            >
              <div className={s.ideasPopoverHead}>
                <span>Pick a starting spark</span>
                <button
                  type="button"
                  className={s.ideasClose}
                  aria-label="Close ideas"
                  onClick={() => setIdeasOpen(false)}
                >
                  ×
                </button>
              </div>
              <div className={s.ideasGrid}>
                {seeds.map(([label, value]) => (
                  <button
                    key={label}
                    type="button"
                    className={s.ideaOption}
                    aria-pressed={idea === value}
                    onClick={() => {
                      setIdea(value);
                      setError("");
                      setIdeasOpen(false);
                      textareaRef.current?.focus();
                    }}
                  >
                    <strong>{label}</strong>
                    <span>{value}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className={s.dockShell} data-busy={busy || waitingForCheck || undefined}>
            <button
              type="button"
              className={s.ideasTrigger}
              aria-expanded={ideasOpen}
              aria-haspopup="dialog"
              aria-label="Character ideas"
              data-active={ideasOpen || undefined}
              disabled={busy || waitingForCheck}
              onClick={() => setIdeasOpen((open) => !open)}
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

        <div className={s.dockQuickSeeds} aria-label="Quick character prompts">
          {seeds.slice(0, 3).map(([label, value]) => (
            <button
              key={label}
              type="button"
              className={s.seed}
              aria-pressed={idea === value}
              disabled={busy || waitingForCheck}
              onClick={() => {
                setIdea(value);
                setError("");
                textareaRef.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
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
        <>
          <label htmlFor="character-idea">
            {existingDraft ? "Or start someone new" : "Who do you have in mind?"}
          </label>
          <textarea
            ref={textareaRef}
            id="character-idea"
            maxLength={1200}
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
            {seeds.slice(0, 3).map(([label, value]) => (
              <button
                key={label}
                type="button"
                className={s.seed}
                aria-pressed={idea === value}
                onClick={() => {
                  setIdea(value);
                  setError("");
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {needsHumanCheck && (
            <AnonymousHumanCheck
              variant="campaign"
              promptNotice={promptNotice}
              onProofChange={setHumanProof}
              onStateChange={setHumanCheckState}
            />
          )}
        </>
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
