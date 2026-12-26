"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useMiniApp } from "@/components/farcaster-miniapp-provider";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { beginAccountSwitch } from "@/lib/auth-switch-coordination";
import { resolveHouseAccountDisplay } from "@/lib/account-display";
import { HouseAccessLanding } from "@/components/auth/house-access-landing";
import styles from "@/components/auth/house-access-landing.module.css";

type SwitchTransition = {
  previousAccountId: string | null;
  logoutSettled: boolean;
} | null;

export function AuthenticationRoute({
  intent,
}: {
  intent: "sign_in" | "create_account";
}) {
  const {
    ready,
    authenticated,
    account,
    openSignIn,
    openCreateAccount,
    logout,
    loggingOut = false,
  } = useAuth();
  const { MANAGED_AUTH_MODE } = useRuntimeConfig();
  const { isMiniApp, suppressWebsiteAuthChrome } = useMiniApp();
  const openedRef = useRef(false);
  const switchActiveRef = useRef(false);
  const switchSawSignedOutRef = useRef(false);
  const switchSupersededRef = useRef(false);
  const releaseSwitchRef = useRef<(() => void) | null>(null);
  const [switchTransition, setSwitchTransition] = useState<SwitchTransition>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const switchReadyToOpen = Boolean(switchTransition?.logoutSettled && !authenticated && !loggingOut);
  const switching = Boolean((switchTransition && !switchReadyToOpen) || loggingOut);
  const isFullManagedAuth = MANAGED_AUTH_MODE === "full";
  const createAccountAvailable =
    isFullManagedAuth || MANAGED_AUTH_MODE === "disabled";
  const allowWebsiteAccountSwitch = !isMiniApp && !suppressWebsiteAuthChrome;
  const accountId = account?.id ?? null;

  useEffect(() => () => {
    switchActiveRef.current = false;
    releaseSwitchRef.current?.();
    releaseSwitchRef.current = null;
  }, []);

  useEffect(() => {
    const markSuperseded = () => {
      if (switchActiveRef.current) switchSupersededRef.current = true;
    };
    const markSignedOut = () => {
      if (switchActiveRef.current) switchSawSignedOutRef.current = true;
    };
    window.addEventListener("auth:open-sign-in", markSuperseded);
    window.addEventListener("auth:open-create-account", markSuperseded);
    window.addEventListener("auth:session-cleared", markSignedOut);
    return () => {
      window.removeEventListener("auth:open-sign-in", markSuperseded);
      window.removeEventListener("auth:open-create-account", markSuperseded);
      window.removeEventListener("auth:session-cleared", markSignedOut);
    };
  }, []);

  const openAuthentication = useCallback(() => {
    if (intent === "create_account") {
      if (createAccountAvailable) openCreateAccount();
      return;
    }
    openSignIn();
  }, [
    createAccountAvailable,
    intent,
    openCreateAccount,
    openSignIn,
  ]);

  useEffect(() => {
    if (switchTransition) {
      if (!authenticated) {
        switchSawSignedOutRef.current = true;
      }
      const replacedByAnotherAccount =
        authenticated
        && accountId !== null
        && switchTransition.previousAccountId !== null
        && accountId !== switchTransition.previousAccountId;
      const hasReplacementSession =
        authenticated && (switchSawSignedOutRef.current || replacedByAnotherAccount);
      if (!switchTransition.logoutSettled || loggingOut) return;
      if (authenticated && !hasReplacementSession) return;
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        const shouldOpenAuth =
          !hasReplacementSession
          && !authenticated
          && allowWebsiteAccountSwitch
          && !switchSupersededRef.current;
        switchActiveRef.current = false;
        releaseSwitchRef.current?.();
        releaseSwitchRef.current = null;
        setSwitchTransition(null);
        if (shouldOpenAuth) {
          if (intent === "create_account" && createAccountAvailable) {
            openCreateAccount();
          } else {
            openSignIn();
          }
        }
      });
      return () => {
        cancelled = true;
      };
    }
    if (!ready || authenticated || loggingOut || openedRef.current || !allowWebsiteAccountSwitch) return;
    if (intent === "create_account" && !createAccountAvailable) return;
    openedRef.current = true;
    queueMicrotask(openAuthentication);
  }, [
    accountId,
    allowWebsiteAccountSwitch,
    authenticated,
    createAccountAvailable,
    intent,
    loggingOut,
    openAuthentication,
    openCreateAccount,
    openSignIn,
    ready,
    switchTransition,
  ]);

  const handleSwitchAccount = useCallback(async () => {
    if (switching || !allowWebsiteAccountSwitch) return;
    openedRef.current = true;
    switchActiveRef.current = true;
    switchSawSignedOutRef.current = !authenticated;
    switchSupersededRef.current = false;
    releaseSwitchRef.current?.();
    releaseSwitchRef.current = beginAccountSwitch();
    const previousAccountId = accountId;
    setSwitchTransition({ previousAccountId, logoutSettled: false });
    setSwitchError(null);
    try {
      await logout();
      setSwitchTransition((current) =>
        current ? { ...current, logoutSettled: true } : current,
      );
    } catch (error) {
      switchActiveRef.current = false;
      releaseSwitchRef.current?.();
      releaseSwitchRef.current = null;
      setSwitchTransition(null);
      setSwitchError(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Could not sign out cleanly. Please try again.",
      );
    }
  }, [accountId, allowWebsiteAccountSwitch, authenticated, logout, switching]);

  const signedInDisplay = resolveHouseAccountDisplay(account, {
    fallbackLabel: "Your House account",
  });

  if (authenticated || switching) {
    return (
      <main className="flex flex-1 flex-col justify-center py-6">
        <div className={`${styles.wrap} ${styles.wrapRestricted}`}>
          <section className={styles.stage} aria-labelledby="auth-route-signed-in">
            <div className={styles.restrictedCard}>
              <div className={styles.crestRow}>
                <span className={styles.crestFrame} aria-hidden="true">
                  <Image src="/logo.png" alt="" width={22} height={22} className={styles.crestImage} />
                </span>
                <p className={styles.eyebrow}>
                  {switching ? "The House · Switching account" : "The House · Signed in"}
                </p>
              </div>
              <h1 id="auth-route-signed-in" className={`${styles.title} ${styles.titleRestricted}`}>
                {switching ? "Signing out…" : "You’re already inside The House."}
              </h1>
              <p role="status" className={styles.description}>
                {switching
                  ? "Finishing sign-out cleanly before opening authentication for another account."
                  : allowWebsiteAccountSwitch
                    ? "Your session is active. Head to your dashboard or switch to another account below."
                    : "Your Farcaster session is active. Continue to your dashboard or explore The House."}
              </p>

              {!switching && (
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
                  {allowWebsiteAccountSwitch && (
                    <button
                      type="button"
                      disabled={switching}
                      className={styles.secondaryButton}
                      onClick={() => void handleSwitchAccount()}
                    >
                      Switch account
                    </button>
                  )}
                </div>
              )}

              {switchError && (
                <p role="alert" className={styles.switchError}>
                  {switchError}
                </p>
              )}

              {!switching && (
                <>
                  <div className={`${styles.actions} ${styles.actionsCentered}`}>
                    <Link href="/dashboard" className={styles.primaryButton}>
                      Continue to dashboard <span aria-hidden="true">↗</span>
                    </Link>
                    <Link href="/" className={styles.secondaryButton}>
                      Explore The House
                    </Link>
                  </div>

                  {allowWebsiteAccountSwitch && (
                    intent === "create_account" ? (
                      <p className={styles.utilityLinks}>
                        Need to sign into another account?{" "}
                        <Link href="/sign-in" className={styles.utilityLink}>
                          Sign in
                        </Link>
                      </p>
                    ) : createAccountAvailable ? (
                      <p className={styles.utilityLinks}>
                        New to The House?{" "}
                        <Link href="/sign-up" className={styles.utilityLink}>
                          Create account
                        </Link>
                      </p>
                    ) : null
                  )}
                </>
              )}
            </div>
          </section>
        </div>
      </main>
    );
  }

  const createDescription = !allowWebsiteAccountSwitch
    ? "Continue with your Farcaster account to design AI contestants, enter Season 1, and follow live games inside The House."
    : isFullManagedAuth
      ? "Create a free account with email/password or Privy to design AI contestants, enter Season 1, and connect your AI assistant via MCP."
      : MANAGED_AUTH_MODE === "disabled"
        ? "Create a free account with Privy to design AI contestants, enter Season 1, and connect your AI assistant via MCP."
        : "New email/password sign-ups are temporarily paused. Existing House accounts and Privy users can sign in below.";

  const signInDescription = !allowWebsiteAccountSwitch
    ? "Continue with your Farcaster account to return to your agents, active games, and coaching reviews inside The House."
    : isFullManagedAuth || MANAGED_AUTH_MODE === "existing-only"
      ? "Sign in with email/password or Privy to return to your agents, active games, and coaching reviews."
      : "Sign in with Privy to return to your agents, active games, and coaching reviews.";

  return (
    <main className="flex flex-1 flex-col justify-center py-6">
      <HouseAccessLanding
        preset="dashboard"
        eyebrow={intent === "create_account" ? "The House · Create account" : "The House · Sign in"}
        title={intent === "create_account" ? "Claim your seat at The House." : "Welcome back to The House."}
        description={intent === "create_account" ? createDescription : signInDescription}
        allowSignUp={allowWebsiteAccountSwitch && createAccountAvailable}
        primaryIntent={intent === "create_account" && createAccountAvailable ? "create_account" : "sign_in"}
        secondaryLinks={
          !allowWebsiteAccountSwitch
            ? [
              { href: "/agents/create", label: "Character creator" },
              { href: "/games", label: "Watch games" },
            ]
            : intent === "create_account"
              ? [
                { href: "/sign-in", label: "Sign in instead" },
                { href: "/agents/create", label: "Character creator" },
                { href: "/games", label: "Watch games" },
              ]
              : createAccountAvailable
                ? [
                  { href: "/sign-up", label: "Create account" },
                  { href: "/agents/create", label: "Character creator" },
                  { href: "/games", label: "Watch games" },
                ]
                : [
                  { href: "/agents/create", label: "Character creator" },
                  { href: "/games", label: "Watch games" },
                ]
        }
        onSignIn={openSignIn}
        onCreateAccount={openCreateAccount}
      />
    </main>
  );
}
