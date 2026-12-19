"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AuthenticationWrapper } from "@/components/authentication-wrapper";
import { HouseActionWakeStatus } from "@/components/cold-start/house-cold-start";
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
  parseMcpOAuthSearchParams,
  type McpOAuthAuthorizeRequest,
} from "@/lib/mcp-oauth";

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
  | { status: "pending"; previousUserId: string | null }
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
  return ordered.length > 0 ? ordered : fallback;
}

export function McpOAuthAuthorizeClient() {
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();
  const parsed = useMemo(
    () => parseMcpOAuthSearchParams(new URLSearchParams(searchKey)),
    [searchKey],
  );

  const { ready, authenticated, openSignIn, logout } = useAuth();
  const runtimeConfig = useRuntimeConfig();
  const { loading: permissionsLoading, user, authError } = usePermissions();

  const [flow, setFlow] = useState<FlowState>({ kind: "checking" });
  const [submitting, setSubmitting] = useState<McpOAuthDecision | null>(null);
  const [signOutTransition, setSignOutTransition] = useState<SignOutTransition>(null);
  const [savedScopeSelection, setSavedScopeSelection] = useState<{
    key: string;
    scopes: McpOAuthScope[];
  } | null>(null);
  const [inspectAttempt, setInspectAttempt] = useState(0);

  const selectionScopeKey = `${searchKey}::${user?.id ?? ""}`;
  const signingOut = signOutTransition?.status === "pending";

  const handleSignOut = useCallback(async () => {
    if (signOutTransition?.status === "pending" || submitting !== null) return;
    const previousUserId = user?.id ?? null;
    setSavedScopeSelection(null);
    setSignOutTransition({ status: "pending", previousUserId });
    setFlow({ kind: "signing_out" });
    try {
      await logout();
    } catch (err) {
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
  }, [logout, signOutTransition?.status, submitting, user?.id]);

  useEffect(() => {
    if (signOutTransition?.status === "pending") {
      const signedOutConfirmed =
        !authenticated
        || (signOutTransition.previousUserId !== null
          && user !== null
          && user.id !== signOutTransition.previousUserId);
      if (!signedOutConfirmed) {
        setFlow({ kind: "signing_out" });
        return;
      }
      setSignOutTransition(null);
      if (!authenticated) {
        setFlow({ kind: "signin" });
        return;
      }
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

  const signedInLabel = user?.displayName
    ?? (user?.handle ? `@${user.handle}` : null)
    ?? user?.walletAddress
    ?? null;
  const showHeaderAccountBar =
    ready
    && authenticated
    && !signingOut
    && flow.kind !== "redirecting"
    && flow.kind !== "signing_out";

  return (
    <main className="min-h-screen bg-[rgb(var(--void))] px-4 py-10 text-[rgb(var(--text-primary))]">
      <section className="mx-auto flex min-h-[72vh] max-w-2xl items-center justify-center">
        <div className="influence-panel w-full rounded-lg p-6 shadow-2xl sm:p-8">
          <div className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-[rgb(var(--border-active)/0.5)] pb-5">
            <div>
              <p className="influence-section-title">OAuth Authorization</p>
              <h1 className="mt-3 text-2xl font-semibold tracking-normal text-[rgb(var(--text-primary))]">
                Game MCP Access
              </h1>
            </div>
            {showHeaderAccountBar && (
              <div className="flex flex-wrap items-center gap-2.5 self-end sm:self-center">
                {signedInLabel && (
                  <span className="max-w-[14rem] truncate text-xs text-[rgb(var(--text-secondary))]">
                    {signedInLabel}
                  </span>
                )}
                <button
                  type="button"
                  onClick={handleSignOut}
                  disabled={signingOut || submitting !== null}
                  className="influence-button-quiet rounded-lg px-3 py-1.5 text-xs font-medium"
                >
                  Sign out
                </button>
              </div>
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

          {flow.kind === "signin" && (
            <div className="space-y-5">
              <p className="influence-copy">
                Sign in to continue the Game MCP authorization flow.
              </p>
              {runtimeConfig.MANAGED_AUTH_MODE === "disabled" ? (
                <button
                  type="button"
                  onClick={openSignIn}
                  className="influence-button-primary rounded-lg px-5 py-2 text-sm font-medium"
                >
                  Sign in
                </button>
              ) : (
                <AuthenticationWrapper
                  managedAuthMode={runtimeConfig.MANAGED_AUTH_MODE}
                  presentation="inline"
                />
              )}
            </div>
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
              onSwitchAccount={authenticated ? handleSignOut : undefined}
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
              onSwitchAccount={authenticated ? handleSignOut : undefined}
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
              selectedScopes={reconcileSelectedScopes(
                savedScopeSelection?.key === selectionScopeKey ? savedScopeSelection.scopes : null,
                flow.preview,
              )}
              onSelectedScopesChange={(scopes) =>
                setSavedScopeSelection({ key: selectionScopeKey, scopes })}
              displayName={user?.displayName}
              walletAddress={user?.walletAddress}
              submitting={submitting}
              onDecision={(decision, selectedScopes) =>
                submitDecision(parsed.request, decision, selectedScopes)}
            />
          )}
        </div>
      </section>
    </main>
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

function ConsentDetails({
  preview,
  selectedScopes,
  onSelectedScopesChange,
  displayName,
  walletAddress,
  submitting,
  onDecision,
}: {
  preview: McpOAuthAuthorizePreview;
  selectedScopes: McpOAuthScope[];
  onSelectedScopesChange: (scopes: McpOAuthScope[]) => void;
  displayName?: string | null;
  walletAddress?: string | null;
  submitting: McpOAuthDecision | null;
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

  const canApprove = selectedScopes.length > 0 && submitting === null;

  return (
    <div className="space-y-6">
      <dl className="grid gap-3 rounded-lg border border-[rgb(var(--border-active)/0.5)] bg-[rgb(var(--surface-raised)/0.42)] p-4 text-sm sm:grid-cols-2">
        <Detail label="Signed in as" value={displayName ?? walletAddress ?? "Current user"} />
        <Detail label="Wallet" value={walletAddress ?? "No wallet"} />
      </dl>

      <div className="space-y-4">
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
          <ScopeGroup title="Puzzler" scopes={grantableGroups.competitions}
            selectedSet={selectedSet} onToggle={toggleScope} disabled={submitting !== null} />
        )}
        {grantableGroups.assets.length > 0 && (
          <ScopeGroup title="Game images" scopes={grantableGroups.assets}
            selectedSet={selectedSet} onToggle={toggleScope} disabled={submitting !== null} />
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

      <details className="rounded-md border border-[rgb(var(--border-active)/0.35)] bg-[rgb(var(--surface-raised)/0.18)] p-3 text-xs">
        <summary className="cursor-pointer select-none text-xs font-medium uppercase tracking-[0.12em] text-[rgb(var(--text-muted))]">
          Debug details
        </summary>
        <dl className="mt-3 grid gap-3 sm:grid-cols-2">
          <Detail label="Client" value={preview.clientId} />
          <Detail label="Selected scopes" value={selectedScopeText || "None selected"} />
          <Detail label="Resource" value={preview.resource} wide />
          <Detail label="Redirect" value={preview.redirectUri} wide />
        </dl>
      </details>

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <button
          type="button"
          onClick={() => onDecision("cancel")}
          disabled={submitting !== null}
          className="influence-button-quiet rounded-lg px-4 py-2 text-sm font-medium"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onDecision("deny")}
          disabled={submitting !== null}
          className="influence-button-secondary rounded-lg px-4 py-2 text-sm font-medium"
        >
          Deny
        </button>
        <button
          type="button"
          onClick={() => onDecision("approve", selectedScopes)}
          disabled={!canApprove}
          className="influence-button-primary rounded-lg px-5 py-2 text-sm font-medium"
        >
          Approve
        </button>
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
    <section className="rounded-lg border border-[rgb(var(--border-active)/0.45)] bg-[rgb(var(--surface-raised)/0.28)] p-4">
      <h2 className="text-sm font-semibold text-[rgb(var(--text-primary))]">
        {title}
      </h2>
      <div className="mt-3 space-y-3">
        {scopes.map((scope) => (
          <label
            key={scope.scope}
            className="grid cursor-pointer grid-cols-[auto_1fr] gap-3 rounded-md p-2 transition hover:bg-[rgb(var(--surface-raised)/0.4)]"
          >
            <input
              type="checkbox"
              checked={selectedSet.has(scope.scope)}
              disabled={disabled}
              onChange={(event) => onToggle(scope.scope, event.target.checked)}
              className="mt-1 h-4 w-4 accent-[rgb(var(--accent-rgb))]"
            />
            <span>
              <span className="block text-sm font-medium text-[rgb(var(--text-primary))]">
                {scope.label}
              </span>
              <span className="mt-1 block text-sm leading-5 text-[rgb(var(--text-secondary))]">
                {scope.description}
              </span>
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}

function Detail({
  label,
  value,
  wide,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <dt className="influence-copy-muted text-xs uppercase tracking-[0.12em]">
        {label}
      </dt>
      <dd className="mt-1 break-words text-[rgb(var(--text-primary)/0.94)]">
        {value}
      </dd>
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
    <div className="py-4">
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
    <div className="space-y-5">
      <div className="rounded-lg border border-[rgb(var(--danger-rgb)/0.34)] bg-[rgb(var(--danger-rgb)/0.08)] p-4">
        <h2 className="text-base font-semibold text-[rgb(var(--text-primary))]">
          {title}
        </h2>
        <p className="mt-2 influence-copy text-sm">{message}</p>
        {details ? <p className="mt-2 influence-copy-muted text-xs">{details}</p> : null}
      </div>

      {(onRetry || onSwitchAccount || redirectTo) ? (
        <div className="flex flex-wrap gap-3">
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="influence-button-primary rounded-lg px-4 py-2 text-sm font-medium"
            >
              Try again
            </button>
          ) : null}
          {onSwitchAccount ? (
            <button
              type="button"
              onClick={onSwitchAccount}
              className="influence-button-secondary rounded-lg px-4 py-2 text-sm font-medium"
            >
              {switchAccountLabel ?? "Sign out and switch account"}
            </button>
          ) : null}
          {redirectTo ? (
            <button
              type="button"
              onClick={() => window.location.assign(redirectTo)}
              className="influence-button-quiet rounded-lg px-4 py-2 text-sm font-medium"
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
