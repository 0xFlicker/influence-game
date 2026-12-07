"use client";

import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import { useMiniApp } from "@/components/farcaster-miniapp-provider";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";

interface PermissionPageGateProps {
  permission: string;
  children: React.ReactNode;
  deniedTitle?: string;
  deniedMessage?: string;
  unauthenticatedMessage?: string;
}

export function PermissionPageGate({
  permission,
  children,
  deniedTitle = "Access denied.",
  deniedMessage = "This page is restricted to authorized operators.",
  unauthenticatedMessage = "Sign in to access this page.",
}: PermissionPageGateProps) {
  const { ready, authenticated, openSignIn } = useAuth();
  const { loading, hasPermission } = usePermissions();
  const { suppressWebsiteAuthChrome, isMiniApp } = useMiniApp();

  if (!ready || loading) {
    return (
      <div className="mx-auto max-w-2xl py-8">
        <HouseColdStartState
          compact
          eyebrow="The House"
          title="Checking access…"
          detail="Verifying your account permissions."
          wakingDetail="The House rests between visits. Waking your account — usually ready in about 15 seconds."
        />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="influence-panel mx-auto flex min-h-64 max-w-lg flex-col items-center justify-center gap-4 rounded-xl px-6 py-10 text-center">
        <p className="influence-copy">
          {isMiniApp || suppressWebsiteAuthChrome
            ? "Connecting with Farcaster…"
            : unauthenticatedMessage}
        </p>
        {!suppressWebsiteAuthChrome && (
          <button
            onClick={openSignIn}
            className="influence-button-primary rounded-lg px-6 py-2"
          >
            Sign in
          </button>
        )}
      </div>
    );
  }

  if (!hasPermission(permission)) {
    return (
      <div className="influence-panel mx-auto flex min-h-64 max-w-lg flex-col items-center justify-center gap-2 rounded-xl px-6 py-10 text-center">
        <p className="influence-copy-strong font-medium">{deniedTitle}</p>
        <p className="influence-copy-muted text-sm">{deniedMessage}</p>
      </div>
    );
  }

  return <>{children}</>;
}
