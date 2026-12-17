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

const seeds = [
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
];

const subscribeHydration = () => () => {};
const isClientHydrated = () => true;
const isServerHydrated = () => false;

export function CreationCta({ composer = false }: { composer?: boolean }) {
  const router = useRouter();
  const auth = useContext(InfluenceAuthContext);
  const authReady = auth ? auth.ready : true;
  const authenticated = auth ? auth.authenticated : false;
  const accountId = auth?.account?.id ?? null;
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
  const [humanProof, setHumanProof] = useState("");
  const [humanCheckState, setHumanCheckState] =
    useState<AnonymousHumanCheckState>("idle");
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const [remoteDraft, setRemoteDraft] =
    useState<ExistingCreationDraftSummary | null>(null);
  const inFlight = useRef(false);

  const localDraft =
    composer && hydrated && authReady
      ? readExistingCreationDraftSummary(accountId)
      : null;

  useEffect(() => {
    if (!composer || !authReady || !authenticated || localDraft) return;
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
  }, [composer, authReady, authenticated, localDraft]);

  const existingDraft = localDraft ?? (authenticated ? remoteDraft : null);

  const proceedToCreator = useCallback(
    async (proof?: string) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setPendingSubmit(false);
      setError("");
      try {
        let href = seasonOneCreationHref(
          await listSeasons(),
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
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not open the creator. Please try again.",
        );
        inFlight.current = false;
        setBusy(false);
      }
    },
    [composer, configuredSeasonSlug, idea, router],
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
      setError("Add an idea or choose a starting point.");
      document.getElementById("character-idea")?.focus();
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
            {seeds.map(([label, value]) => (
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
