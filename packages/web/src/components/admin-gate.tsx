"use client";

import { useEffect } from "react";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuth } from "@/hooks/use-auth";
import { observeAuthSession } from "@/lib/auth-switch-coordination";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import {
  HouseAccessDenied,
  HouseAccessLanding,
} from "@/components/auth/house-access-landing";

/** Gates content behind the `view_admin` permission (or admin role). */
export function AdminGate({ children, allowedRoles = [] }: { children: React.ReactNode; allowedRoles?: string[] }) {
  const { ready, authenticated, account } = useAuth();
  const { loading, isAdmin, roles = [] } = usePermissions();

  useEffect(() => {
    observeAuthSession(authenticated, account?.id ?? null);
  }, [account?.id, authenticated]);

  if (!ready || loading) {
    return (
      <div className="mx-auto max-w-2xl py-8">
        <HouseColdStartState
          compact
          eyebrow="The House · Administration"
          title="Checking operator access…"
          detail="Verifying your account permissions."
          wakingDetail="The House rests between visits. Waking administration — usually ready in about 15 seconds."
        />
      </div>
    );
  }

  if (!authenticated) {
    return <HouseAccessLanding preset="admin" />;
  }

  if (!isAdmin && !allowedRoles.some(role => roles.includes(role))) {
    return (
      <HouseAccessDenied
        eyebrow="The House · Administration"
        title="Access denied."
        message="Administration tools are restricted to authorized accounts."
        secondaryLinks={[
          { href: "/dashboard", label: "Go to dashboard" },
          { href: "/", label: "Return to The House" },
        ]}
      />
    );
  }

  return <>{children}</>;
}

/** Generic gate: renders children only if the user has the required permission. */
export function PermissionGate({
  permission,
  children,
  fallback = null,
}: {
  permission: string;
  children: React.ReactNode;
  fallback?: React.ReactNode;
}) {
  const { loading, hasPermission } = usePermissions();

  if (loading) return null;
  if (!hasPermission(permission)) return <>{fallback}</>;
  return <>{children}</>;
}
