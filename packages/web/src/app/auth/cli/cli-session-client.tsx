"use client";

import { useEffect, useRef, useState } from "react";
import { parseCliSessionHandoff, type CliSessionRequest } from "@influence/engine/cli-session-contract";
import { AUTH_GENERATION_KEY, useAuth } from "@/hooks/use-auth";
import { apiFetch, ApiError, AUTH_TOKEN_KEY, getAuthToken, type AuthMe } from "@/lib/api";
import styles from "@/app/oauth/mcp/authorize/authorize.module.css";

type HandoffState = { scope: string; phase: "idle" | "checking" | "sending" | "done" | "error"; message?: string };
class CliHandoffError extends Error {}

export function CliSessionClient({ request }: { request: CliSessionRequest }) {
  const { ready, authenticated, account, openSignIn, openCreateAccount, logout } = useAuth();
  const scope = JSON.stringify([request.apiOrigin, request.callbackUrl, request.state, authenticated, account?.id]);
  const [handoff, setHandoff] = useState<HandoffState>({ scope, phase: "idle" });
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const openedSignIn = useRef(false);
  const phase = handoff.scope === scope ? handoff.phase : "idle";
  const busy = phase === "checking" || phase === "sending" || switchingAccount;

  useEffect(() => {
    const invalidate = () => {
      active.current?.abort(); active.current = null;
      setHandoff({ scope, phase: "idle" });
    };
    const onStorage = (event: StorageEvent) => {
      if ([AUTH_GENERATION_KEY, AUTH_TOKEN_KEY, "influence_auth_broadcast"].includes(event.key ?? "")) invalidate();
    };
    window.addEventListener("auth:session-ready", invalidate);
    window.addEventListener("auth:session-cleared", invalidate);
    window.addEventListener("auth:expired", invalidate);
    window.addEventListener("storage", onStorage);
    return () => {
      active.current?.abort(); active.current = null;
      window.removeEventListener("auth:session-ready", invalidate);
      window.removeEventListener("auth:session-cleared", invalidate);
      window.removeEventListener("auth:expired", invalidate);
      window.removeEventListener("storage", onStorage);
    };
  }, [scope]);

  useEffect(() => {
    if (!ready || authenticated || openedSignIn.current) return;
    openedSignIn.current = true;
    queueMicrotask(openSignIn);
  }, [ready, authenticated, openSignIn]);

  async function handleSwitchAccount() {
    if (!logout || busy) return;
    active.current?.abort();
    active.current = null;
    setHandoff({ scope, phase: "idle" });
    setSwitchingAccount(true);
    setSwitchError(null);
    try {
      await logout();
      openedSignIn.current = true;
      openSignIn();
    } catch (error) {
      setSwitchError(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Could not sign out cleanly. Try again.",
      );
    } finally {
      setSwitchingAccount(false);
    }
  }

  async function authorize() {
    if (!ready || !authenticated || !account || busy || phase === "done") return;
    const token = getAuthToken();
    if (!token) { openSignIn(); return; }
    const generation = localStorage.getItem(AUTH_GENERATION_KEY);
    const controller = new AbortController();
    active.current?.abort(); active.current = controller;
    const current = () => active.current === controller && getAuthToken() === token && localStorage.getItem(AUTH_GENERATION_KEY) === generation;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    let callbackStarted = false;
    setHandoff({ scope, phase: "checking" });
    try {
      // Keep the app's configured browser transport; the waiting CLI verifies
      // this same session at the exact requested API before acknowledging it.
      const me = await apiFetch<AuthMe>("/api/auth/me", { signal: controller.signal, credentials: "omit", redirect: "error" });
      if (!current()) return;
      if (me.id !== account.id) throw new CliHandoffError("The API session belongs to a different account. Sign in again.");
      const body = parseCliSessionHandoff({ apiOrigin: request.apiOrigin, state: request.state, token });
      setHandoff({ scope, phase: "sending" });
      callbackStarted = true;
      const response = await fetch(request.callbackUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal,
      });
      if (!current()) return;
      if (!response.ok) throw new CliHandoffError("The waiting terminal rejected this request. Restart the CLI and use its new sign-in link.");
      const acknowledgement: unknown = await response.json();
      if (!current()) return;
      if (!acknowledgement || typeof acknowledgement !== "object" || !("ok" in acknowledgement) || acknowledgement.ok !== true) {
        throw new CliHandoffError("The terminal did not confirm sign-in. Check the terminal before retrying.");
      }
      setHandoff({ scope, phase: "done" });
    } catch (error) {
      if (!current()) return;
      const message = error instanceof ApiError && error.status === 401 ? "Your session expired. Sign in again, then authorize the CLI."
        : controller.signal.aborted ? "The sign-in request timed out. Check the terminal, then retry if it is still waiting."
        : error instanceof TypeError ? callbackStarted ? "Could not reach the waiting terminal. If it closed, restart the CLI and use its new sign-in link." : "Could not verify the API session. Check the connection and retry."
        : error instanceof ApiError ? "The API could not verify this session. Sign in again or retry."
        : error instanceof CliHandoffError ? error.message : "Could not complete CLI sign-in. Check the terminal and retry.";
      setHandoff({ scope, phase: "error", message });
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) {
        if (!current()) setHandoff({ scope, phase: "idle" });
        active.current = null;
      }
    }
  }

  return (
    <main className={`${styles.main} ${styles.mainCompact}`}>
      <section className={styles.panel} aria-labelledby="cli-session-title">
        <div className={styles.panelInner}>
          <div className={styles.consentHeader}>
            <p className={styles.eyebrow}>The House · Local CLI</p>
            <h1 id="cli-session-title" className={styles.title}>
              Authorize local CLI
            </h1>
            <p className={styles.subtitle}>
              Give the waiting terminal your current House session for this API.
              Only continue if you started this command — the CLI keeps the permissions of your account.
            </p>
          </div>

          <div className={styles.bridgeGrid}>
            <div className={styles.bridgeNode}>
              <span className={styles.bridgeIcon} aria-hidden="true">
                {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
                <img src="/logo.png" alt="" />
              </span>
              <span className={styles.bridgeKicker}>The House</span>
              <strong className={styles.bridgeName}>
                {authenticated ? account?.displayName ?? "Your account" : "Sign in or create account"}
              </strong>
              <span className={styles.bridgeMeta}>
                {authenticated ? "Active session" : "Browser sign-in"}
              </span>
            </div>
            <span className={styles.bridgeLink} aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M9 12h6M13 8l4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <div className={styles.bridgeNode}>
              <span className={styles.bridgeIcon} aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <path d="M4 6h16v12H4zM8 10l3 2.5L8 15M13 15h4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <span className={styles.bridgeKicker}>Target API</span>
              <strong className={styles.bridgeName}>Local terminal</strong>
              <span className={`${styles.bridgeMeta} font-mono`}>{request.apiOrigin}</span>
            </div>
          </div>

          {!ready ? (
            <p role="status" className="mt-6 text-sm text-white/75">
              Preparing sign-in…
            </p>
          ) : !authenticated ? (
            <div className={styles.decisionBar}>
              <p className={styles.decisionNote}>
                Sign in with an existing House account or create a new one, then confirm access for your terminal.
              </p>
              <div className={styles.decisionButtons}>
                {typeof openCreateAccount === "function" && (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={openCreateAccount}
                  >
                    Create account
                  </button>
                )}
                <button
                  type="button"
                  className={styles.primaryButton}
                  onClick={openSignIn}
                >
                  Open sign in
                </button>
              </div>
            </div>
          ) : phase === "done" ? (
            <div className="mt-6 rounded-xl border border-emerald-400/30 bg-emerald-500/10 p-4">
              <p role="status" className="text-sm font-medium text-emerald-100">
                CLI authorized. Return to your terminal. You can close this tab.
              </p>
            </div>
          ) : (
            <>
              <div className={styles.accountCard}>
                <div>
                  <span className={styles.detailLabel}>Signed in</span>
                  <p className={styles.detailValue}>Signed in as {account?.displayName}.</p>
                </div>
                {typeof logout === "function" && (
                  <button
                    type="button"
                    disabled={busy}
                    className={styles.switchButton}
                    onClick={() => void handleSwitchAccount()}
                  >
                    {switchingAccount ? "Switching…" : "Switch account"}
                  </button>
                )}
              </div>

              <div className={styles.decisionBar}>
                <p className={styles.decisionNote}>
                  Switching accounts keeps this CLI sign-in request open.
                </p>
                <div className={styles.decisionButtons}>
                  <button
                    type="button"
                    disabled={busy}
                    className={styles.primaryButton}
                    onClick={() => void authorize()}
                  >
                    {phase === "checking"
                      ? "Checking API session…"
                      : phase === "sending"
                        ? "Authorizing terminal…"
                        : phase === "error"
                          ? "Retry authorization"
                          : "Authorize local CLI"}
                  </button>
                </div>
              </div>
            </>
          )}

          {handoff.scope === scope && handoff.message && (
            <div className={styles.problemBox}>
              <p role="alert" className={styles.problemMessage}>{handoff.message}</p>
            </div>
          )}
          {switchError && (
            <div className={styles.problemBox}>
              <p role="alert" className={styles.problemMessage}>{switchError}</p>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
