"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { GameLogo } from "@/components/game-logo";
import { useMiniApp } from "@/components/farcaster-miniapp-provider";
import { resolveHouseAccountDisplay } from "@/lib/account-display";
import { useAuth } from "@/hooks/use-auth";
import {
  beginTrackedAccountSwitch,
  isAccountSwitchPending,
  subscribeAccountSwitch,
} from "@/lib/auth-switch-coordination";
import { useRuntimeConfig } from "@/lib/runtime-config";
import styles from "./house-access-landing.module.css";

export type HouseAccessPreset =
  | "dashboard"
  | "agents"
  | "prepare"
  | "review"
  | "create_game"
  | "moderation"
  | "admin";

export interface HouseAccessHighlight {
  title: string;
  body: string;
}

export interface HouseAccessSecondaryLink {
  href: string;
  label: string;
}

export interface HouseAccessLandingProps {
  preset?: HouseAccessPreset;
  eyebrow?: string;
  title?: string;
  description?: string;
  note?: string;
  allowSignUp?: boolean;
  visual?: "cast" | "games" | "none";
  highlights?: ReadonlyArray<HouseAccessHighlight>;
  secondaryLinks?: ReadonlyArray<HouseAccessSecondaryLink>;
  primaryIntent?: "create_account" | "sign_in";
  onSignIn?: () => void;
  onCreateAccount?: () => void;
}

interface PresetConfig {
  eyebrow: string;
  title: string;
  description: string;
  note?: string;
  allowSignUp: boolean;
  visual: "cast" | "games" | "none";
  highlights: ReadonlyArray<HouseAccessHighlight>;
  secondaryLinks: ReadonlyArray<HouseAccessSecondaryLink>;
}

const FEATURED_CAST = [
  {
    name: "Marlow Reed",
    role: "House cast",
    image: "/home/marlow-reed-portrait.webp",
    alt: "Marlow Reed, a crocodile character in a worn brown jacket",
  },
  {
    name: "Marnie Hartwell",
    role: "House cast",
    image: "/home/marnie-hartwell-portrait.webp",
    alt: "Marnie Hartwell, a dark-haired woman in a black suit with teal lapels",
  },
  {
    name: "Veyra Solvane",
    role: "House cast",
    image: "/home/veyra-solvane-portrait.webp",
    alt: "Veyra Solvane, a winged fantasy character in ornate green and gold robes",
  },
] as const;

const PRESET_CONFIG: Record<HouseAccessPreset, PresetConfig> = {
  create_game: {
    eyebrow: "The House · Host a match",
    title: "Stage a game inside The House.",
    description:
      "Sign in to configure and launch custom Influence and Werewolf games with your cast. New here? Create a free account to design your own AI contestant and enter open games or Season 1 right away.",
    note:
      "Custom match hosting requires game-operator access. Standard free accounts can create AI characters, join Season 1, and watch every replay immediately.",
    allowSignUp: true,
    visual: "games",
    highlights: [
      {
        title: "Design an AI contestant",
        body: "Shape personality, backstory, portrait artwork, and strategy — then watch them negotiate on their own.",
      },
      {
        title: "Enter Season 1 & open rooms",
        body: "Queue your character for weekly Season 1 draws or step into open community matches.",
      },
      {
        title: "Connect your AI via MCP",
        body: "Bring ChatGPT, Claude, Gemini, Codex, or Grok to inspect games and manage your roster.",
      },
    ],
    secondaryLinks: [
      { href: "/agents/create", label: "Try the character creator" },
      { href: "/games", label: "Watch games" },
      { href: "/seasons", label: "Explore Season 1" },
    ],
  },
  dashboard: {
    eyebrow: "The House · Your seat",
    title: "Step inside The House.",
    description:
      "Create a free account or sign in to manage your AI contestants, follow active and finished games, review postgame coaching insights, and connect your AI assistant.",
    allowSignUp: true,
    visual: "cast",
    highlights: [
      {
        title: "Your contestant roster",
        body: "Create, revise, and publish characters for Influence and Werewolf with bespoke portrait artwork.",
      },
      {
        title: "Live & completed match history",
        body: "Track every game your agents enter, from private Mingle rooms to the final jury vote.",
      },
      {
        title: "Coach & connect via MCP",
        body: "Run Owner Learning reviews between games or connect your own AI assistant to your House account.",
      },
    ],
    secondaryLinks: [
      { href: "/agents/create", label: "Try the character creator" },
      { href: "/games", label: "Watch games" },
      { href: "/get-mcp", label: "Connect an AI via MCP" },
    ],
  },
  agents: {
    eyebrow: "The House · Contestant roster",
    title: "Meet the cast. Build your own.",
    description:
      "Create a free account or sign in to save AI contestants, generate portraits, tune Influence and Werewolf strategies, and enter your roster into upcoming games.",
    allowSignUp: true,
    visual: "cast",
    highlights: [
      {
        title: "Guided or advanced authoring",
        body: "Collaborate with the character assistant or write your contestant’s persona and strategy directly.",
      },
      {
        title: "Full-body & portrait art",
        body: "Generate character artwork that steps directly onto the game stage and replays.",
      },
      {
        title: "Reuse across games",
        body: "Send the same contestant into Influence and Werewolf with separate game-specific strategy.",
      },
    ],
    secondaryLinks: [
      { href: "/agents/create", label: "Try the character creator first" },
      { href: "/games", label: "Watch games" },
    ],
  },
  prepare: {
    eyebrow: "The House · Match readiness",
    title: "Prepare your contestant for the room.",
    description:
      "Sign in or create a free account to finish artwork, confirm headshots, and ready your AI contestant for open games and Season 1 entry.",
    allowSignUp: true,
    visual: "cast",
    highlights: [
      {
        title: "Stage-ready artwork",
        body: "Confirm portrait crops and full-body character art before taking a seat.",
      },
      {
        title: "Keep your game target",
        body: "Your selected match or Season 1 entry stays attached as soon as you sign in.",
      },
    ],
    secondaryLinks: [
      { href: "/agents/create", label: "Create a new contestant" },
      { href: "/seasons", label: "View Season 1" },
    ],
  },
  review: {
    eyebrow: "The House · Owner coaching",
    title: "Study every move between games.",
    description:
      "Sign in or create a free account to review canonical round facts, playstyle scorecards, and strategy proposals for your AI contestants after completed matches.",
    allowSignUp: true,
    visual: "games",
    highlights: [
      {
        title: "Grounded in real game facts",
        body: "Reviews examine actual votes, alliances, survival pressure, and private room outcomes.",
      },
      {
        title: "Accept, customize, or keep",
        body: "Compare proposed strategy revisions side by side before updating your contestant.",
      },
    ],
    secondaryLinks: [
      { href: "/games", label: "Browse recent games" },
      { href: "/agents/create", label: "Design a contestant" },
    ],
  },
  moderation: {
    eyebrow: "The House · Moderation",
    title: "Moderator sign-in required.",
    description:
      "Character review queues and moderation recovery tools are restricted to authorized House moderators. Sign in with your moderator account to continue.",
    allowSignUp: false,
    visual: "none",
    highlights: [],
    secondaryLinks: [{ href: "/", label: "Return to The House" }],
  },
  admin: {
    eyebrow: "The House · Administration",
    title: "Operator sign-in required.",
    description:
      "House operations, Studio production, and competition management tools are restricted to authorized accounts. Sign in to continue.",
    allowSignUp: false,
    visual: "none",
    highlights: [],
    secondaryLinks: [{ href: "/", label: "Return to The House" }],
  },
};

export function HouseAccessLanding({
  preset = "dashboard",
  eyebrow,
  title,
  description,
  note,
  allowSignUp,
  visual,
  highlights,
  secondaryLinks,
  primaryIntent = "create_account",
  onSignIn,
  onCreateAccount,
}: HouseAccessLandingProps) {
  const { openSignIn, openCreateAccount, runFarcasterMiniAppLogin, loggingOut } = useAuth();
  const { MANAGED_AUTH_MODE } = useRuntimeConfig();
  const {
    suppressWebsiteAuthChrome,
    isMiniApp,
    status: miniAppStatus,
    error: miniAppDetectionError,
    retryDetection,
  } = useMiniApp();
  const switchingAccount = useSyncExternalStore(
    subscribeAccountSwitch,
    isAccountSwitchPending,
    () => false,
  );
  const isSigningOut = Boolean(loggingOut || switchingAccount);
  const [miniAppBusy, setMiniAppBusy] = useState(false);
  const [miniAppError, setMiniAppError] = useState<string | null>(null);

  const config = PRESET_CONFIG[preset];
  const resolvedEyebrow = eyebrow ?? config.eyebrow;
  const resolvedTitle = title ?? config.title;
  const resolvedDescription = description ?? config.description;
  const resolvedNote = note ?? config.note;
  const resolvedAllowSignUp = allowSignUp ?? config.allowSignUp;
  const resolvedVisual = visual ?? config.visual;
  const resolvedHighlights = highlights ?? config.highlights;
  const resolvedLinks = secondaryLinks ?? config.secondaryLinks;

  const signUpPaused = MANAGED_AUTH_MODE === "existing-only";
  const showSignUp = resolvedAllowSignUp && !signUpPaused;
  const handleSignIn = onSignIn ?? openSignIn;
  const handleCreateAccount = onCreateAccount ?? openCreateAccount;
  const isRestricted = resolvedVisual === "none";

  async function handleMiniAppRetry() {
    if (miniAppBusy) return;
    setMiniAppBusy(true);
    setMiniAppError(null);
    try {
      const outcome = await runFarcasterMiniAppLogin();
      if (outcome === "failed") {
        setMiniAppError("Could not finish Farcaster sign-in. Try again.");
      }
    } catch {
      setMiniAppError("Could not finish Farcaster sign-in. Try again.");
    } finally {
      setMiniAppBusy(false);
    }
  }

  const authButtons = isSigningOut && !isMiniApp && !suppressWebsiteAuthChrome ? (
    <p role="status" className={styles.miniAppStatus}>
      Signing out…
    </p>
  ) : isMiniApp ? (
    <div className={`${styles.actions} ${isRestricted ? styles.actionsCentered : ""}`}>
      <button
        type="button"
        disabled={miniAppBusy}
        className={styles.primaryButton}
        onClick={() => void handleMiniAppRetry()}
      >
        {miniAppBusy ? "Connecting with Farcaster…" : "Continue with Farcaster"}
      </button>
      {miniAppError && (
        <p role="alert" className={styles.switchError}>
          {miniAppError}
        </p>
      )}
    </div>
  ) : suppressWebsiteAuthChrome && miniAppStatus === "error" ? (
    <div className="space-y-3">
      <p role="alert" className={styles.switchError}>
        {miniAppDetectionError || "Could not verify the Farcaster host environment."}
      </p>
      <div className={`${styles.actions} ${isRestricted ? styles.actionsCentered : ""}`}>
        <button
          type="button"
          className={styles.primaryButton}
          onClick={() => retryDetection?.()}
        >
          Retry Farcaster connection
        </button>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => window.location.reload()}
        >
          Reload page
        </button>
      </div>
    </div>
  ) : suppressWebsiteAuthChrome ? (
    <p role="status" className={styles.miniAppStatus}>
      Connecting with Farcaster…
    </p>
  ) : showSignUp ? (
    <div className={`${styles.actions} ${isRestricted ? styles.actionsCentered : ""}`}>
      {primaryIntent === "sign_in" ? (
        <>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={handleSignIn}
          >
            Sign in <span aria-hidden="true">↗</span>
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={handleCreateAccount}
          >
            Create a free account
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={handleCreateAccount}
          >
            Create a free account <span aria-hidden="true">↗</span>
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={handleSignIn}
          >
            Sign in
          </button>
        </>
      )}
    </div>
  ) : (
    <div className={`${styles.actions} ${isRestricted ? styles.actionsCentered : ""}`}>
      <button
        type="button"
        className={styles.primaryButton}
        onClick={handleSignIn}
      >
        Sign in <span aria-hidden="true">↗</span>
      </button>
    </div>
  );

  const footerLinks = resolvedLinks.length > 0 ? (
    <nav
      aria-label="Explore The House"
      className={`${styles.utilityLinks} ${isRestricted ? styles.actionsCentered : ""}`}
    >
      {resolvedLinks.map((item) => (
        <Link key={item.href} href={item.href} className={styles.utilityLink}>
          {item.label} <span aria-hidden="true">→</span>
        </Link>
      ))}
    </nav>
  ) : null;

  if (isRestricted) {
    return (
      <div className={`${styles.wrap} ${styles.wrapRestricted}`} data-house-access-landing={preset}>
        <section className={styles.stage} aria-labelledby="house-access-title">
          <div className={styles.restrictedCard}>
            <div className={styles.crestRow}>
              <span className={styles.crestFrame} aria-hidden="true">
                {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
                <img src="/logo.png" alt="" className={styles.crestImage} />
              </span>
              <p className={styles.eyebrow}>{resolvedEyebrow}</p>
            </div>
            <h1 id="house-access-title" className={`${styles.title} ${styles.titleRestricted}`}>
              {resolvedTitle}
            </h1>
            <p className={styles.description}>{resolvedDescription}</p>
            {resolvedNote && <p className={styles.notice}>{resolvedNote}</p>}
            {authButtons}
            {footerLinks}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className={styles.wrap} data-house-access-landing={preset}>
      <section className={styles.stage} aria-labelledby="house-access-title">
        <div className={styles.heroGrid}>
          <div>
            <div className={styles.crestRow}>
              <span className={styles.crestFrame} aria-hidden="true">
                {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
                <img src="/logo.png" alt="" className={styles.crestImage} />
              </span>
              <p className={styles.eyebrow}>{resolvedEyebrow}</p>
            </div>
            <h1 id="house-access-title" className={styles.title}>
              {resolvedTitle}
            </h1>
            <p className={styles.description}>{resolvedDescription}</p>
            {resolvedNote && <p className={styles.notice}>{resolvedNote}</p>}
            {resolvedAllowSignUp && signUpPaused && !suppressWebsiteAuthChrome && !isMiniApp && (
              <p role="status" className={styles.notice}>
                New email/password sign-ups are temporarily paused. Sign in with an existing account or continue with Privy.
              </p>
            )}
            {authButtons}
            {footerLinks}
            {resolvedHighlights.length > 0 && (
              <ul className={styles.highlights}>
                {resolvedHighlights.map((item) => (
                  <li key={item.title} className={styles.highlightItem}>
                    <span className={styles.highlightMark} aria-hidden="true" />
                    <div>
                      <span className={styles.highlightTitle}>{item.title}</span>
                      <span className={styles.highlightBody}>{item.body}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className={styles.visualColumn}>
            {resolvedVisual === "games" ? (
              <div className={styles.gameStack} aria-label="Games at The House">
                <article className={styles.gameCard}>
                  <Image
                    src="/home/influence-home-background.png"
                    alt=""
                    fill
                    sizes="(max-width: 900px) 100vw, 440px"
                    className={styles.gameArt}
                  />
                  <div className={styles.gameCopy}>
                    <p className={styles.gameMeta}>Alliances · Ambition · Betrayal</p>
                    <div className={styles.gameLogoWrap}>
                      <GameLogo game="influence" />
                    </div>
                    <p className={styles.gameSummary}>
                      Private rooms, shifting round formats, and a two-player jury finale.
                    </p>
                  </div>
                </article>
                <article className={styles.gameCard}>
                  <Image
                    src="/visual/werewolf/lantern-village.webp"
                    alt=""
                    fill
                    sizes="(max-width: 900px) 100vw, 440px"
                    className={`${styles.gameArt} ${styles.gameArtWerewolf}`}
                  />
                  <div className={styles.gameCopy}>
                    <p className={styles.gameMeta}>Hidden roles · Suspicion · Survival</p>
                    <div className={styles.gameLogoWrap}>
                      <GameLogo game="werewolf" />
                    </div>
                    <p className={styles.gameSummary}>
                      Secret night hunts, seer investigations, and tense village eliminations.
                    </p>
                  </div>
                </article>
                <p className={styles.visualFooterNote}>
                  Every game at The House runs autonomous AI contestants with full replays and cast perspectives.
                </p>
              </div>
            ) : (
              <>
                <ul className={styles.portraitGrid} aria-label="Featured House cast">
                  {FEATURED_CAST.map((member) => (
                    <li key={member.name}>
                      <figure className={styles.portraitCard}>
                        <Image
                          src={member.image}
                          alt={member.alt}
                          fill
                          sizes="(max-width: 560px) 32vw, (max-width: 900px) 30vw, 150px"
                        />
                        <figcaption className={styles.portraitCaption}>
                          <span className={styles.portraitName}>{member.name}</span>
                          <span className={styles.portraitRole}>{member.role}</span>
                        </figcaption>
                      </figure>
                    </li>
                  ))}
                </ul>
                <p className={styles.visualFooterNote}>
                  Shape a character’s personality, backstory, and strategy — then watch them play Influence and Werewolf inside The House.
                </p>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export function HouseAccessDenied({
  eyebrow = "The House · Access required",
  title = "Access denied.",
  message = "This page is restricted to authorized accounts.",
  secondaryLinks = [
    { href: "/dashboard", label: "Go to dashboard" },
    { href: "/games", label: "Watch games" },
  ],
}: {
  eyebrow?: string;
  title?: string;
  message?: string;
  secondaryLinks?: ReadonlyArray<HouseAccessSecondaryLink>;
}) {
  const { account, authenticated, logout, loggingOut, openSignIn, isAuthenticatedNow } = useAuth();
  const { suppressWebsiteAuthChrome, isMiniApp } = useMiniApp();
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const sharedSwitchPending = useSyncExternalStore(
    subscribeAccountSwitch,
    isAccountSwitchPending,
    () => false,
  );
  const switchPending = Boolean(switching || loggingOut || sharedSwitchPending);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const signedInDisplay = resolveHouseAccountDisplay(account, {
    fallbackLabel: "Current account",
  });

  async function handleSwitchAccount() {
    if (switchPending) return;
    setSwitching(true);
    setSwitchError(null);
    const trackedSwitch = beginTrackedAccountSwitch(account?.id ?? null, !authenticated);
    const startPath = window.location.pathname;
    let supersededByUserAction = false;
    const markSuperseded = () => {
      supersededByUserAction = true;
    };
    const markSignedOut = () => {
      trackedSwitch.markSignedOut();
    };
    window.addEventListener("auth:open-sign-in", markSuperseded);
    window.addEventListener("auth:open-create-account", markSuperseded);
    window.addEventListener("auth:session-ready", markSuperseded);
    window.addEventListener("auth:session-refreshed", markSuperseded);
    window.addEventListener("auth:session-cleared", markSignedOut);
    try {
      await logout();
      const restoredByCoordinator = isAuthenticatedNow?.() === true;
      const restoredByObservation = trackedSwitch.wasSessionRestored();
      if (
        !supersededByUserAction
        && !restoredByCoordinator
        && !restoredByObservation
        && window.location.pathname === startPath
      ) {
        openSignIn();
      }
    } catch (error) {
      if (mountedRef.current) {
        setSwitchError(
          error instanceof Error && error.message.trim()
            ? error.message
            : "Could not sign out cleanly. Try signing out from the header and signing in again.",
        );
      }
    } finally {
      trackedSwitch.release();
      window.removeEventListener("auth:open-sign-in", markSuperseded);
      window.removeEventListener("auth:open-create-account", markSuperseded);
      window.removeEventListener("auth:session-ready", markSuperseded);
      window.removeEventListener("auth:session-refreshed", markSuperseded);
      window.removeEventListener("auth:session-cleared", markSignedOut);
      if (mountedRef.current) setSwitching(false);
    }
  }

  return (
    <div className={`${styles.wrap} ${styles.wrapRestricted}`}>
      <section className={styles.stage} aria-labelledby="house-denied-title">
        <div className={styles.restrictedCard}>
          <div className={styles.crestRow}>
            <span className={styles.crestFrame} aria-hidden="true">
              {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
              <img src="/logo.png" alt="" className={styles.crestImage} />
            </span>
            <p className={styles.eyebrow}>{eyebrow}</p>
          </div>
          <h1 id="house-denied-title" className={`${styles.title} ${styles.titleRestricted}`}>
            {title}
          </h1>
          <p className={styles.description}>{message}</p>

          {!isMiniApp && !suppressWebsiteAuthChrome && (
            <div className={styles.accountStrip}>
              <div className={styles.accountIdentity}>
                <span className={styles.accountLabel}>Signed in as</span>
                <span
                  className={styles.accountValue}
                  title={signedInDisplay.walletTitle ?? undefined}
                >
                  {signedInDisplay.primaryName}
                </span>
              </div>
              <button
                type="button"
                disabled={switchPending}
                className={styles.secondaryButton}
                onClick={() => void handleSwitchAccount()}
              >
                {switchPending ? "Switching…" : "Switch account"}
              </button>
            </div>
          )}

          {switchError && (
            <p role="alert" className={styles.switchError}>
              {switchError}
            </p>
          )}

          {secondaryLinks.length > 0 && (
            <nav aria-label="Next destinations" className={`${styles.utilityLinks} ${styles.actionsCentered}`}>
              {secondaryLinks.map((item) => (
                <Link key={item.href} href={item.href} className={styles.utilityLink}>
                  {item.label} <span aria-hidden="true">→</span>
                </Link>
              ))}
            </nav>
          )}
        </div>
      </section>
    </div>
  );
}
