"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { HouseAccessLanding } from "@/components/auth/house-access-landing";
import styles from "@/components/auth/house-access-landing.module.css";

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
  } = useAuth();
  const { MANAGED_AUTH_MODE } = useRuntimeConfig();
  const openedRef = useRef(false);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const createAccountAvailable =
    intent === "create_account" && MANAGED_AUTH_MODE === "full";

  const openAuthentication = useCallback(() => {
    if (intent === "create_account") {
      if (MANAGED_AUTH_MODE === "full") openCreateAccount();
      return;
    }
    openSignIn();
  }, [
    intent,
    MANAGED_AUTH_MODE,
    openCreateAccount,
    openSignIn,
  ]);

  useEffect(() => {
    if (!ready || authenticated || openedRef.current) return;
    if (intent === "create_account" && !createAccountAvailable) return;
    openedRef.current = true;
    queueMicrotask(openAuthentication);
  }, [
    authenticated,
    createAccountAvailable,
    intent,
    openAuthentication,
    ready,
  ]);

  const handleSwitchAccount = useCallback(async () => {
    if (switching) return;
    setSwitching(true);
    setSwitchError(null);
    try {
      await logout();
      openedRef.current = true;
      openAuthentication();
    } catch (error) {
      setSwitchError(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Could not sign out cleanly. Please try again.",
      );
    } finally {
      setSwitching(false);
    }
  }, [logout, openAuthentication, switching]);

  const signedInLabel =
    account?.displayName
    ?? (account?.handle ? `@${account.handle}` : null)
    ?? account?.walletAddress
    ?? "Your House account";

  if (authenticated) {
    return (
      <main className="flex flex-1 flex-col justify-center py-6">
        <div className={`${styles.wrap} ${styles.wrapRestricted}`}>
          <section className={styles.stage} aria-labelledby="auth-route-signed-in">
            <div className={styles.restrictedCard}>
              <div className={styles.crestRow}>
                <span className={styles.crestFrame} aria-hidden="true">
                  <Image src="/logo.png" alt="" width={22} height={22} className={styles.crestImage} />
                </span>
                <p className={styles.eyebrow}>The House · Signed in</p>
              </div>
              <h1 id="auth-route-signed-in" className={`${styles.title} ${styles.titleRestricted}`}>
                You’re already inside The House.
              </h1>
              <p role="status" className={styles.description}>
                Your session is active. Head to your dashboard or switch to another account below.
              </p>

              <div className={styles.accountStrip}>
                <div className={styles.accountIdentity}>
                  <span className={styles.accountLabel}>Signed in as</span>
                  <span className={styles.accountValue}>{signedInLabel}</span>
                </div>
                <button
                  type="button"
                  disabled={switching}
                  className={styles.secondaryButton}
                  onClick={() => void handleSwitchAccount()}
                >
                  {switching ? "Switching…" : "Switch account"}
                </button>
              </div>

              {switchError && (
                <p role="alert" className={styles.switchError}>
                  {switchError}
                </p>
              )}

              <div className={`${styles.actions} ${styles.actionsCentered}`}>
                <Link href="/dashboard" className={styles.primaryButton}>
                  Continue to dashboard <span aria-hidden="true">↗</span>
                </Link>
                <Link href="/" className={styles.secondaryButton}>
                  Explore The House
                </Link>
              </div>

              <p className={styles.utilityLinks}>
                {intent === "create_account" ? (
                  <>
                    Need to sign into another account?{" "}
                    <Link href="/sign-in" className={styles.utilityLink}>
                      Sign in
                    </Link>
                  </>
                ) : (
                  <>
                    New to The House?{" "}
                    <Link href="/sign-up" className={styles.utilityLink}>
                      Create account
                    </Link>
                  </>
                )}
              </p>
            </div>
          </section>
        </div>
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col justify-center py-6">
      <HouseAccessLanding
        preset="dashboard"
        eyebrow={intent === "create_account" ? "The House · Create account" : "The House · Sign in"}
        title={intent === "create_account" ? "Claim your seat at The House." : "Welcome back to The House."}
        description={
          intent === "create_account"
            ? "Create a free account with email/password or Privy to design AI contestants, enter Season 1, and connect your AI assistant via MCP."
            : "Sign in with email/password, Privy email, or your wallet to return to your agents, active games, and coaching reviews."
        }
        note={
          intent === "create_account" && !createAccountAvailable
            ? "Email/password account creation is temporarily unavailable. You can still sign in with an existing account."
            : undefined
        }
        allowSignUp={intent === "create_account" ? createAccountAvailable : MANAGED_AUTH_MODE !== "existing-only"}
        primaryIntent={intent === "create_account" ? "create_account" : "sign_in"}
        secondaryLinks={
          intent === "create_account"
            ? [
              { href: "/sign-in", label: "Sign in instead" },
              { href: "/agents/create", label: "Character creator" },
              { href: "/games", label: "Watch games" },
            ]
            : [
              { href: "/sign-up", label: "Create account" },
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
