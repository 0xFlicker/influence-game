"use client";
import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AnonymousHumanCheck,
  type AnonymousHumanCheckState,
} from "@/components/anonymous-human-check";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { listSeasons } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import {
  SEASON_ONE_HREF,
  seasonOneCreationHref,
  writeCampaignIdea,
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
export function CreationCta({ composer = false }: { composer?: boolean }) {
  const router = useRouter();
  const auth = useContext(InfluenceAuthContext);
  const authReady = auth ? auth.ready : true;
  const authenticated = auth ? auth.authenticated : false;
  const { TURNSTILE_SITE_KEY: siteKey } = useRuntimeConfig();
  const needsHumanCheck = composer && authReady && !authenticated && Boolean(siteKey);

  const [idea, setIdea] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [humanProof, setHumanProof] = useState("");
  const [humanCheckState, setHumanCheckState] =
    useState<AnonymousHumanCheckState>("idle");
  const [pendingSubmit, setPendingSubmit] = useState(false);
  const inFlight = useRef(false);

  const proceedToCreator = useCallback(
    async (proof?: string) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setPendingSubmit(false);
      setError("");
      try {
        let href = seasonOneCreationHref(await listSeasons());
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
    [composer, idea, router],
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
      {composer && (
        <>
          <label htmlFor="character-idea">Who do you have in mind?</label>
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
            <div className={s.humancheck}>
              <AnonymousHumanCheck
                variant="campaign"
                promptNotice={promptNotice}
                onProofChange={setHumanProof}
                onStateChange={setHumanCheckState}
              />
            </div>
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
          Try your first message. Create an account to keep building.
        </p>
      )}
      {error && (
        <div role="alert" className={s.status}>
          <p>{error}</p>
          <Link href={SEASON_ONE_HREF} className={s.textlink}>
            View Season 1
          </Link>
        </div>
      )}
    </form>
  );
}
