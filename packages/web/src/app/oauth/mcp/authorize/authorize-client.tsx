"use client";

import { subscribeAuthSessionEvents } from "@/lib/auth-session-events";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AuthenticationWrapper } from "@/components/authentication-wrapper";
import { HouseActionWakeStatus } from "@/components/cold-start/house-cold-start";
import { useMiniApp } from "@/components/farcaster-miniapp-provider";
import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import {
  ApiError,
  authorizeMcpOAuth,
  isDatabaseWakingError,
  type McpOAuthAuthorizePreview,
  type McpOAuthDecision,
  type McpOAuthScope,
  type McpOAuthScopePreview,
} from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import {
  resolveHouseAccountDisplay,
  type HouseAccountDisplay,
} from "@/lib/account-display";
import {
  describeMcpOAuthClient,
  parseMcpOAuthSearchParams,
  summarizeRequestedMcpScopes,
  type McpOAuthAuthorizeRequest,
  type McpOAuthClientDisplay,
} from "@/lib/mcp-oauth";
import styles from "./authorize.module.css";

type FlowState =
  | { kind: "checking" }
  | { kind: "signing_out" }
  | { kind: "signin" }
  | { kind: "invalid"; message: string; details?: string; redirectTo?: string }
  | { kind: "ready"; preview: McpOAuthAuthorizePreview }
  | { kind: "denied"; message: string; redirectTo?: string }
  | { kind: "error"; message: string; redirectTo?: string; waking?: boolean; signOutFailed?: boolean }
  | { kind: "redirecting"; label: string; detail: string; steps: readonly [string, string, string] };

type SignOutTransition =
  | { status: "pending"; previousUserId: string | null; logoutSettled: boolean }
  | { status: "failed"; message: string }
  | null;

function reconcileSelectedScopes(
  saved: McpOAuthScope[] | null,
  preview: McpOAuthAuthorizePreview,
): McpOAuthScope[] {
  const fallback = preview.selectedScopes.length > 0
    ? preview.selectedScopes
    : preview.defaultSelectedScopes;
  if (saved === null) return fallback;
  if (saved.length === 0) return [];

  const grantableByScope = new Map(
    preview.grantableScopes.map((entry) => [entry.scope, entry]),
  );
  const kept = new Set<McpOAuthScope>(
    saved.filter((scope) => grantableByScope.has(scope)),
  );
  // Drop any scope whose prerequisite was dropped from the refreshed grantable set.
  let changed = true;
  while (changed) {
    changed = false;
    for (const scope of [...kept]) {
      const def = grantableByScope.get(scope);
      if (def && !def.requiredScopes.every((req) => kept.has(req))) {
        kept.delete(scope);
        changed = true;
      }
    }
  }
  const ordered = preview.grantableScopes
    .map((entry) => entry.scope)
    .filter((scope) => kept.has(scope));
  return ordered;
}

export function McpOAuthAuthorizeClient() {
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();
  const parsed = useMemo(
    () => parseMcpOAuthSearchParams(new URLSearchParams(searchKey)),
    [searchKey],
  );

  const { ready, authenticated, logout, loggingOut = false, runFarcasterMiniAppLogin } = useAuth();
  const runtimeConfig = useRuntimeConfig();
  const {
    isMiniApp,
    suppressWebsiteAuthChrome,
    status: miniAppStatus,
    error: miniAppDetectionError,
    retryDetection,
  } = useMiniApp();
  const { loading: permissionsLoading, user, authError } = usePermissions();
  const allowWebsiteAccountSwitch = !isMiniApp && !suppressWebsiteAuthChrome;
  const allowSignUp = allowWebsiteAccountSwitch && runtimeConfig.MANAGED_AUTH_MODE !== "existing-only";

  const [flow, setFlow] = useState<FlowState>({ kind: "checking" });
  const [submitting, setSubmitting] = useState<McpOAuthDecision | null>(null);
  const [signOutTransition, setSignOutTransition] = useState<SignOutTransition>(null);
  const signOutActiveRef = useRef(false);
  const signOutSawSignedOutRef = useRef(false);
  const [miniAppBusy, setMiniAppBusy] = useState(false);

  useEffect(() => {
    const markSignedOut = () => {
      if (signOutActiveRef.current) signOutSawSignedOutRef.current = true;
    };
    const unsubscribeAuth = subscribeAuthSessionEvents({
      "auth:session-cleared": markSignedOut,
    });
    return () => {
      signOutActiveRef.current = false;
      unsubscribeAuth();
    };
  }, []);
  const [miniAppError, setMiniAppError] = useState<string | null>(null);
  const [savedScopeSelection, setSavedScopeSelection] = useState<{
    key: string;
    scopes: McpOAuthScope[];
  } | null>(null);
  const [inspectAttempt, setInspectAttempt] = useState(0);

  const selectionScopeKey = `${searchKey}::${user?.id ?? ""}`;
  const signingOut = signOutTransition?.status === "pending" || Boolean(loggingOut);
  const clientInfo = useMemo<McpOAuthClientDisplay | null>(
    () => (parsed.ok ? describeMcpOAuthClient(parsed.request) : null),
    [parsed],
  );
  const requestedCapabilities = useMemo(
    () => (parsed.ok ? summarizeRequestedMcpScopes(parsed.request.scope) : []),
    [parsed],
  );

  const handleMiniAppSignIn = useCallback(async () => {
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
  }, [miniAppBusy, runFarcasterMiniAppLogin]);

  const handleSignOut = useCallback(async () => {
    if (signOutTransition?.status === "pending" || loggingOut || submitting !== null) return;
    const previousUserId = user?.id ?? null;
    signOutActiveRef.current = true;
    signOutSawSignedOutRef.current = !authenticated;
    setSavedScopeSelection(null);
    setSignOutTransition({ status: "pending", previousUserId, logoutSettled: false });
    setFlow({ kind: "signing_out" });
    try {
      await logout();
      setSignOutTransition((current) =>
        current?.status === "pending"
          ? { ...current, logoutSettled: true }
          : current,
      );
    } catch (err) {
      signOutActiveRef.current = false;
      signOutSawSignedOutRef.current = false;
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : "Could not sign out of your current account. Please try again.";
      setSignOutTransition({ status: "failed", message });
      setFlow({
        kind: "error",
        message,
        signOutFailed: true,
      });
    }
  }, [authenticated, loggingOut, logout, signOutTransition?.status, submitting, user?.id]);

  useEffect(() => {
    if (signOutTransition?.status === "pending") {
      if (!authenticated) {
        signOutSawSignedOutRef.current = true;
      }
      const signedOutConfirmed =
        !authenticated
        || signOutSawSignedOutRef.current
        || (signOutTransition.previousUserId !== null
          && user !== null
          && user.id !== signOutTransition.previousUserId);
      if (!signedOutConfirmed || !signOutTransition.logoutSettled || loggingOut) {
        setFlow({ kind: "signing_out" });
        return;
      }
      signOutActiveRef.current = false;
      signOutSawSignedOutRef.current = false;
      setSignOutTransition(null);
      if (!authenticated) {
        setFlow({ kind: "signin" });
      }
      return;
    }

    if (signOutTransition?.status === "failed") {
      if (!authenticated) {
        setSignOutTransition(null);
        setFlow({ kind: "signin" });
        return;
      }
      setFlow({
        kind: "error",
        message: signOutTransition.message,
        signOutFailed: true,
      });
      return;
    }

    if (!parsed.ok) {
      setFlow({
        kind: "invalid",
        message: parsed.message,
        details: parsed.missing.length > 0
          ? `Missing: ${parsed.missing.join(", ")}`
          : undefined,
      });
      return;
    }

    if (!ready || !runtimeConfig.ready) {
      setFlow({ kind: "checking" });
      return;
    }

    if (loggingOut) {
      setFlow({ kind: "signing_out" });
      return;
    }

    if (!authenticated) {
      setFlow({ kind: "signin" });
      return;
    }

    if (permissionsLoading || (!user && !authError)) {
      setFlow({ kind: "checking" });
      return;
    }

    if (authError) {
      setFlow({ kind: "signin" });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setFlow({ kind: "checking" });
    authorizeMcpOAuth(parsed.request, "inspect", undefined, { signal: controller.signal })
      .then((result) => {
        if (cancelled) return;
        if ("redirectTo" in result) {
          setFlow({
            kind: "error",
            message: "The authorization request returned a redirect before approval.",
            redirectTo: result.redirectTo,
          });
          return;
        }
        setFlow({ kind: "ready", preview: result });
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        const parsedError = parseApiError(err);
        if (err instanceof ApiError && err.status === 403) {
          setFlow({
            kind: "denied",
            message: parsedError.message,
            redirectTo: parsedError.redirectTo,
          });
          return;
        }
        const waking = isDatabaseWakingError(err);
        setFlow({
          kind: err instanceof ApiError && err.status === 400 ? "invalid" : "error",
          message: waking
            ? "The House is still waking up. Try again in a moment."
            : parsedError.message,
          redirectTo: parsedError.redirectTo,
          waking,
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    parsed,
    ready,
    authenticated,
    permissionsLoading,
    user,
    authError,
    runtimeConfig.ready,
    loggingOut,
    signOutTransition,
    inspectAttempt,
  ]);

  const submitDecision = useCallback(async (
    request: McpOAuthAuthorizeRequest,
    decision: Exclude<McpOAuthDecision, "inspect">,
    selectedScopes?: McpOAuthScope[],
  ) => {
    if (decision === "approve" && selectedScopes) {
      setSavedScopeSelection({ key: selectionScopeKey, scopes: selectedScopes });
    }
    setSubmitting(decision);
    setFlow({
      kind: "redirecting",
      label: decision === "approve" ? "Approving access…" : "Returning to client…",
      detail: decision === "approve"
        ? "Issuing your authorization code and redirecting back to the client."
        : "Closing the request and redirecting back to the client.",
      steps: decision === "approve"
        ? ["Recording grant", "Minting code", "Returning to client"]
        : ["Closing request", "Preparing redirect", "Returning to client"],
    });

    try {
      const result = await authorizeMcpOAuth(request, decision, selectedScopes);
      if (!("redirectTo" in result)) {
        setFlow({
          kind: "error",
          message: "The authorization server did not return a redirect.",
        });
        return;
      }
      window.location.assign(result.redirectTo);
    } catch (err) {
      const parsedError = parseApiError(err);
      const waking = isDatabaseWakingError(err);
      setFlow({
        kind: "error",
        message: waking
          ? "The House is still waking up. Try again in a moment."
          : parsedError.message,
        redirectTo: parsedError.redirectTo,
        waking,
      });
    } finally {
      setSubmitting(null);
    }
  }, [selectionScopeKey]);

  const accountDisplay = useMemo(
    () => (user ? resolveHouseAccountDisplay(user, { fallbackLabel: "Your House account" }) : null),
    [user],
  );
  const showHeaderAccountBar =
    ready
    && authenticated
    && allowWebsiteAccountSwitch
    && !signingOut
    && flow.kind !== "redirecting"
    && flow.kind !== "signing_out";
  const isTwoColumnSignIn = flow.kind === "signin";

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <Link href="/" className={styles.wordmark}>
          <span className={styles.wordmarkCrest} aria-hidden="true">
            {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
            <img src="/logo.png" alt="" />
          </span>
          The House
        </Link>
        <div className={styles.headerRight}>
          {showHeaderAccountBar ? (
            <>
              {accountDisplay && (
                <span
                  className={styles.headerUser}
                  title={accountDisplay.walletTitle ?? undefined}
                >
                  {accountDisplay.primaryName}
                </span>
              )}
              <button
                type="button"
                onClick={handleSignOut}
                disabled={signingOut || submitting !== null}
                className={styles.headerSignOut}
              >
                Sign out
              </button>
            </>
          ) : (
            <span className={styles.headerTag}>Game MCP · OAuth</span>
          )}
        </div>
      </header>

      <main className={`${styles.main} ${isTwoColumnSignIn ? "" : styles.mainCompact}`}>
        <section className={styles.panel} aria-labelledby="mcp-oauth-title">
          {flow.kind === "signin" ? (
            <div className={styles.signInGrid}>
              <div className={styles.signInIntro}>
                <p className={styles.eyebrow}>
                  {clientInfo ? `The House × ${clientInfo.name}` : "OAuth Authorization"}
                </p>
                <h1 id="mcp-oauth-title" className={styles.title}>
                  Game MCP Access
                </h1>
                <p className={styles.subtitle}>
                  {!allowWebsiteAccountSwitch
                    ? `Sign in with your Farcaster House account to connect ${clientInfo?.name ?? "your AI assistant"} to your AI contestants, Influence and Werewolf games, and replays.`
                    : allowSignUp
                      ? `Sign in or create a free House account to connect ${clientInfo?.name ?? "your AI assistant"} to your AI contestants, Influence and Werewolf games, and replays.`
                      : `Sign in to your House account or continue with Privy to connect ${clientInfo?.name ?? "your AI assistant"} to your AI contestants, Influence and Werewolf games, and replays.`}
                </p>

                {clientInfo && (
                  <ConnectionBridge
                    accountName="Your House account"
                    accountDetail={
                      !allowWebsiteAccountSwitch
                        ? "Farcaster sign-in"
                        : allowSignUp
                          ? "Sign in or create free"
                          : "Sign in to connect"
                    }
                    clientName={clientInfo.name}
                    clientDetail={clientInfo.hostLabel}
                  />
                )}

                {!allowSignUp && allowWebsiteAccountSwitch && (
                  <p role="status" className={styles.reassurance}>
                    New email/password sign-ups are temporarily paused. Sign in with an existing account or continue with Privy.
                  </p>
                )}

                {requestedCapabilities.length > 0 && (
                  <ul className={styles.capabilityList} aria-label="Requested capabilities">
                    {requestedCapabilities.map((item) => (
                      <li key={item.id} className={styles.capabilityItem}>
                        <span className={styles.capabilityDiamond} aria-hidden="true" />
                        <div>
                          <span className={styles.capabilityTitle}>
                            {item.label}
                            {item.privileged && (
                              <span className={styles.capabilityBadge}>Role required</span>
                            )}
                          </span>
                          <span className={styles.capabilityDetail}>{item.detail}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                <p className={styles.reassurance}>
                  You’ll review and choose exact permissions on the next step before
                  any access is granted.
                </p>
              </div>

              <div className={styles.signInAuth}>
                {isMiniApp ? (
                  <div className="space-y-4">
                    <p className={styles.subtitle}>
                      Continue with your Farcaster account to review permissions for{" "}
                      {clientInfo?.name ?? "this MCP client"}.
                    </p>
                    <button
                      type="button"
                      disabled={miniAppBusy}
                      className={styles.primaryButton}
                      onClick={() => void handleMiniAppSignIn()}
                    >
                      {miniAppBusy ? "Connecting with Farcaster…" : "Continue with Farcaster"}
                    </button>
                    {miniAppError && (
                      <p role="alert" className={styles.problemMessage}>
                        {miniAppError}
                      </p>
                    )}
                  </div>
                ) : suppressWebsiteAuthChrome && miniAppStatus === "error" ? (
                  <div className="space-y-4">
                    <p role="alert" className={styles.problemMessage}>
                      {miniAppDetectionError || "Could not verify the Farcaster host environment."}
                    </p>
                    <div className={styles.decisionButtons}>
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
                  <p role="status" className={styles.subtitle}>
                    Connecting with Farcaster…
                  </p>
                ) : (
                  <AuthenticationWrapper
                    managedAuthMode={runtimeConfig.MANAGED_AUTH_MODE}
                    presentation="inline"
                    surface="embedded"
                  />
                )}
              </div>
            </div>
          ) : (
            <div className={styles.panelInner}>
              <div className={styles.consentHeader}>
                <p className={styles.eyebrow}>
                  {clientInfo ? `The House × ${clientInfo.name}` : "OAuth Authorization"}
                </p>
                <h1 id="mcp-oauth-title" className={styles.title}>
                  Game MCP Access
                </h1>
                {flow.kind === "ready" && (
                  <p className={styles.subtitle}>
                    {clientInfo?.name ?? "This MCP client"} is requesting access to
                    your House account. Choose which permissions to grant below.
                  </p>
                )}
              </div>

              {flow.kind === "checking" && (
                <StatusActivity
                  steps={["Checking session", "Verifying client", "Preparing scopes"]}
                  title="Checking authorization…"
                  detail="Verifying your account and loading the requested permissions."
                />
              )}

              {flow.kind === "signing_out" && (
                <StatusActivity
                  steps={["Ending session", "Clearing credentials", "Ready to sign in"]}
                  title="Signing out…"
                  detail="Ending your current session so you can sign in with another account."
                />
              )}

              {flow.kind === "invalid" && (
                <ProblemState
                  title="Invalid OAuth Request"
                  message={flow.message}
                  details={flow.details}
                  redirectTo={flow.redirectTo}
                />
              )}

              {flow.kind === "denied" && (
                <ProblemState
                  title={parsed.ok && isProducerAuthorizationRequest(parsed.request)
                    ? "MCP Role Required"
                    : "Authorization Denied"}
                  message={flow.message}
                  redirectTo={flow.redirectTo}
                  onSwitchAccount={authenticated && allowWebsiteAccountSwitch ? handleSignOut : undefined}
                />
              )}

              {flow.kind === "error" && (
                <ProblemState
                  title={
                    flow.signOutFailed
                      ? "Sign-out Failed"
                      : flow.waking
                        ? "The House is still waking up"
                        : "Authorization Error"
                  }
                  message={flow.message}
                  redirectTo={flow.redirectTo}
                  onRetry={() => {
                    setSignOutTransition(null);
                    setInspectAttempt((count) => count + 1);
                  }}
                  onSwitchAccount={authenticated && allowWebsiteAccountSwitch ? handleSignOut : undefined}
                  switchAccountLabel={flow.signOutFailed ? "Try signing out again" : undefined}
                />
              )}

              {flow.kind === "redirecting" && (
                <StatusActivity
                  steps={flow.steps}
                  title={flow.label}
                  detail={flow.detail}
                />
              )}

              {flow.kind === "ready" && parsed.ok && (
                <ConsentDetails
                  preview={flow.preview}
                  clientInfo={clientInfo}
                  selectedScopes={reconcileSelectedScopes(
                    savedScopeSelection?.key === selectionScopeKey ? savedScopeSelection.scopes : null,
                    flow.preview,
                  )}
                  onSelectedScopesChange={(scopes) =>
                    setSavedScopeSelection({ key: selectionScopeKey, scopes })}
                  accountDisplay={accountDisplay ?? resolveHouseAccountDisplay(null, { fallbackLabel: "Your House account" })}
                  submitting={submitting}
                  signingOut={signingOut}
                  onSwitchAccount={allowWebsiteAccountSwitch ? handleSignOut : undefined}
                  onDecision={(decision, selectedScopes) =>
                    submitDecision(parsed.request, decision, selectedScopes)}
                />
              )}
            </div>
          )}
        </section>

        <p className={styles.privacyFoot}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <rect x="5" y="10" width="14" height="11" rx="3" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
          OAuth 2.1 with PKCE. Your password and private credentials are never shared with connected clients.
        </p>
      </main>
    </div>
  );
}

function isProducerAuthorizationRequest(request: McpOAuthAuthorizeRequest): boolean {
  if (!request.scope.split(/\s+/).includes("producer")) return false;
  if (!request.resource) return true;
  try {
    return new URL(request.resource).pathname === "/mcp";
  } catch {
    return false;
  }
}

function ConnectionBridge({
  accountName,
  accountDetail,
  accountTitle,
  clientName,
  clientDetail,
}: {
  accountName: string;
  accountDetail: string;
  accountTitle?: string;
  clientName: string;
  clientDetail: string;
}) {
  return (
    <div className={styles.bridgeGrid}>
      <div className={styles.bridgeNode}>
        <span className={styles.bridgeIcon} aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
          <img src="/logo.png" alt="" />
        </span>
        <span className={styles.bridgeKicker}>The House</span>
        <strong className={styles.bridgeName} title={accountTitle}>{accountName}</strong>
        <span className={styles.bridgeMeta}>{accountDetail}</span>
      </div>
      <span className={styles.bridgeLink} aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <path d="M6 9h12m0 0-3-3m3 3-3 3M18 15H6m0 0 3-3m-3 3 3 3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <div className={styles.bridgeNode}>
        <span className={styles.bridgeIcon} aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
            <path d="M12 3l2.2 5.3L20 10.5l-5.8 2.2L12 18l-2.2-5.3L4 10.5l5.8-2.2L12 3z" strokeLinejoin="round" />
          </svg>
        </span>
        <span className={styles.bridgeKicker}>MCP Client</span>
        <strong className={styles.bridgeName}>{clientName}</strong>
        <span className={styles.bridgeMeta}>{clientDetail}</span>
      </div>
    </div>
  );
}

function ConsentDetails({
  preview,
  clientInfo,
  selectedScopes,
  onSelectedScopesChange,
  accountDisplay,
  submitting,
  signingOut,
  onSwitchAccount,
  onDecision,
}: {
  preview: McpOAuthAuthorizePreview;
  clientInfo: McpOAuthClientDisplay | null;
  selectedScopes: McpOAuthScope[];
  onSelectedScopesChange: (scopes: McpOAuthScope[]) => void;
  accountDisplay: HouseAccountDisplay;
  submitting: McpOAuthDecision | null;
  signingOut: boolean;
  onSwitchAccount?: () => void;
  onDecision: (
    decision: Exclude<McpOAuthDecision, "inspect">,
    selectedScopes?: McpOAuthScope[],
  ) => void;
}) {
  const selectedSet = useMemo(() => new Set(selectedScopes), [selectedScopes]);
  const selectedScopeText = selectedScopes.join(" ");
  const grantableGroups = useMemo(() => ({
    agents: preview.grantableScopes.filter((scope) => scope.group === "agents"),
    games: preview.grantableScopes.filter((scope) => scope.group === "games"),
    moderation: preview.grantableScopes.filter((scope) => scope.group === "moderation"),
    competitions: preview.grantableScopes.filter((scope) => scope.group === "competitions"),
    assets: preview.grantableScopes.filter((scope) => scope.group === "assets"),
    developer: preview.grantableScopes.filter((scope) => scope.group === "developer"),
  }), [preview.grantableScopes]);

  const toggleScope = useCallback((scope: McpOAuthScope, checked: boolean) => {
    const next = new Set(selectedScopes);
    if (checked) {
      next.add(scope);
      const definition = preview.grantableScopes.find((entry) => entry.scope === scope);
      for (const requiredScope of definition?.requiredScopes ?? []) {
        next.add(requiredScope);
      }
    } else {
      next.delete(scope);
      for (const entry of preview.grantableScopes) {
        if (entry.requiredScopes.includes(scope)) {
          next.delete(entry.scope);
        }
      }
    }
    const ordered = preview.grantableScopes
      .map((entry) => entry.scope)
      .filter((entry) => next.has(entry));
    onSelectedScopesChange(ordered);
  }, [onSelectedScopesChange, preview.grantableScopes, selectedScopes]);

  const canApprove = selectedScopes.length > 0 && submitting === null && !signingOut;

  return (
    <div>
      {clientInfo && (
        <ConnectionBridge
          accountName={accountDisplay.primaryName}
          accountDetail={accountDisplay.secondaryHandle ?? "Active House session"}
          accountTitle={accountDisplay.walletTitle ?? undefined}
          clientName={clientInfo.name}
          clientDetail={clientInfo.hostLabel}
        />
      )}

      <div className={styles.accountCard}>
        <dl className={styles.accountDetails}>
          <div>
            <dt className={styles.detailLabel}>Signed in as</dt>
            <dd
              className={styles.detailValue}
              title={accountDisplay.walletTitle ?? undefined}
            >
              {accountDisplay.primaryName}
              {accountDisplay.secondaryHandle ? (
                <span className={styles.detailHandle}>{accountDisplay.secondaryHandle}</span>
              ) : null}
            </dd>
          </div>
        </dl>
        {onSwitchAccount && (
          <button
            type="button"
            onClick={onSwitchAccount}
            disabled={signingOut || submitting !== null}
            className={styles.switchButton}
          >
            Switch account
          </button>
        )}
      </div>

      <div className={styles.scopesHeadingRow}>
        <h2 className={styles.scopesHeading}>Permissions</h2>
        <p className={styles.scopesCounter}>
          {selectedScopes.length} of {preview.grantableScopes.length} selected
        </p>
      </div>

      <div className={styles.scopeGroups}>
        {grantableGroups.agents.length > 0 && (
          <ScopeGroup
            title="Agents"
            scopes={grantableGroups.agents}
            selectedSet={selectedSet}
            disabled={submitting !== null}
            onToggle={toggleScope}
          />
        )}
        {grantableGroups.games.length > 0 && (
          <ScopeGroup
            title="Games"
            scopes={grantableGroups.games}
            selectedSet={selectedSet}
            disabled={submitting !== null}
            onToggle={toggleScope}
          />
        )}
        {grantableGroups.moderation.length > 0 && (
          <ScopeGroup
            title="Moderation"
            scopes={grantableGroups.moderation}
            selectedSet={selectedSet}
            disabled={submitting !== null}
            onToggle={toggleScope}
          />
        )}
        {grantableGroups.competitions.length > 0 && (
          <ScopeGroup
            title="Puzzler"
            scopes={grantableGroups.competitions}
            selectedSet={selectedSet}
            onToggle={toggleScope}
            disabled={submitting !== null}
          />
        )}
        {grantableGroups.assets.length > 0 && (
          <ScopeGroup
            title="Game images"
            scopes={grantableGroups.assets}
            selectedSet={selectedSet}
            onToggle={toggleScope}
            disabled={submitting !== null}
          />
        )}
        {grantableGroups.developer.length > 0 && (
          <ScopeGroup
            title="Developer access"
            scopes={grantableGroups.developer}
            selectedSet={selectedSet}
            disabled={submitting !== null}
            onToggle={toggleScope}
          />
        )}
      </div>

      {preview.blockedScopes.length > 0 && (
        <div className={styles.blockedBox}>
          <p className={styles.blockedTitle}>
            Not available on this account
          </p>
          <ul className={styles.blockedList}>
            {preview.blockedScopes.map((scope) => (
              <li key={scope.scope}>
                <strong>{scope.label}</strong> — {scope.reason}
              </li>
            ))}
          </ul>
          {onSwitchAccount && (
            <p className={styles.blockedHint}>
              Need those permissions from a different House account?{" "}
              <button
                type="button"
                onClick={onSwitchAccount}
                disabled={signingOut || submitting !== null}
                className={styles.inlineLinkButton}
              >
                Switch to another account
              </button>
            </p>
          )}
        </div>
      )}

      <details className={styles.debugDetails}>
        <summary className={styles.debugSummary}>
          Debug details
        </summary>
        <dl className={styles.debugGrid}>
          <DebugDetail label="Client" value={preview.clientId} />
          <DebugDetail label="Selected scopes" value={selectedScopeText || "None selected"} />
          <DebugDetail label="Resource" value={preview.resource} wide />
          <DebugDetail label="Redirect" value={preview.redirectUri} wide />
        </dl>
      </details>

      <div className={styles.decisionBar}>
        <p className={styles.decisionNote}>
          {selectedScopes.length === 0
            ? "Select at least one permission to approve."
            : onSwitchAccount
              ? "Switching accounts keeps this OAuth request intact."
              : "Review your selected permissions before approving."}
        </p>
        <div className={styles.decisionButtons}>
          <button
            type="button"
            onClick={() => onDecision("cancel")}
            disabled={submitting !== null}
            className={styles.quietButton}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onDecision("deny")}
            disabled={submitting !== null}
            className={styles.secondaryButton}
          >
            Deny
          </button>
          <button
            type="button"
            onClick={() => onDecision("approve", selectedScopes)}
            disabled={!canApprove}
            className={styles.primaryButton}
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}

function ScopeGroup({
  title,
  scopes,
  selectedSet,
  disabled,
  onToggle,
}: {
  title: string;
  scopes: McpOAuthScopePreview[];
  selectedSet: Set<McpOAuthScope>;
  disabled: boolean;
  onToggle: (scope: McpOAuthScope, checked: boolean) => void;
}) {
  return (
    <section className={styles.scopeGroup}>
      <h3 className={styles.scopeGroupTitle}>{title}</h3>
      <div className={styles.scopeList}>
        {scopes.map((scope) => (
          <label key={scope.scope} className={styles.scopeRow}>
            <input
              type="checkbox"
              checked={selectedSet.has(scope.scope)}
              disabled={disabled}
              onChange={(event) => onToggle(scope.scope, event.target.checked)}
              className={styles.scopeCheckbox}
            />
            <span>
              <span className={styles.scopeLabel}>{scope.label}</span>
              <span className={styles.scopeDescription}>{scope.description}</span>
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}

function DebugDetail({
  label,
  value,
  wide,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={wide ? styles.debugWide : undefined}>
      <dt className={styles.detailLabel}>{label}</dt>
      <dd className={styles.debugValue}>{value}</dd>
    </div>
  );
}

function StatusActivity({
  steps,
  title,
  detail,
}: {
  steps: readonly [string, string, string];
  title: string;
  detail: string;
}) {
  return (
    <div className="pt-6">
      <HouseActionWakeStatus
        active
        steps={steps}
        initialTitle={title}
        initialDetail={detail}
        wakingTitle="Waking The House…"
        wakingDetail="The House rests between visits. Preparing your authorization screen — usually ready in about 15 seconds."
      />
    </div>
  );
}

function ProblemState({
  title,
  message,
  details,
  redirectTo,
  onRetry,
  onSwitchAccount,
  switchAccountLabel,
}: {
  title: string;
  message: string;
  details?: string;
  redirectTo?: string;
  onRetry?: () => void;
  onSwitchAccount?: () => void;
  switchAccountLabel?: string;
}) {
  return (
    <div>
      <div className={styles.problemBox}>
        <h2 className={styles.problemTitle}>{title}</h2>
        <p className={styles.problemMessage}>{message}</p>
        {details ? <p className={styles.problemDetails}>{details}</p> : null}
      </div>

      {(onRetry || onSwitchAccount || redirectTo) ? (
        <div className={styles.problemActions}>
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className={styles.primaryButton}
            >
              Try again
            </button>
          ) : null}
          {onSwitchAccount ? (
            <button
              type="button"
              onClick={onSwitchAccount}
              className={onRetry ? styles.secondaryButton : styles.primaryButton}
            >
              {switchAccountLabel ?? "Sign out and switch account"}
            </button>
          ) : null}
          {redirectTo ? (
            <button
              type="button"
              onClick={() => window.location.assign(redirectTo)}
              className={styles.quietButton}
            >
              Return
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function parseApiError(err: unknown): { message: string; redirectTo?: string } {
  if (!(err instanceof ApiError)) {
    return { message: err instanceof Error ? err.message : "Unexpected authorization error." };
  }

  try {
    const body = JSON.parse(err.message) as {
      error?: unknown;
      error_description?: unknown;
      redirectTo?: unknown;
    };
    return {
      message:
        typeof body.error_description === "string"
          ? body.error_description
          : typeof body.error === "string"
            ? body.error
            : "Authorization request failed.",
      redirectTo: typeof body.redirectTo === "string" ? body.redirectTo : undefined,
    };
  } catch {
    return { message: err.message };
  }
}
