"use client";

import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import { observeAuthSession } from "@/lib/auth-switch-coordination";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import {
  HouseAccessDenied,
  HouseAccessLanding,
  type HouseAccessPreset,
  type HouseAccessSecondaryLink,
} from "@/components/auth/house-access-landing";

interface PermissionPageGateProps {
  permission: string;
  requiredPermissions?: ReadonlyArray<string>;
  requiredRoles?: ReadonlyArray<string>;
  children: React.ReactNode;
  accessPreset?: HouseAccessPreset;
  deniedEyebrow?: string;
  deniedTitle?: string;
  deniedMessage?: string;
  deniedLinks?: ReadonlyArray<HouseAccessSecondaryLink>;
  unauthenticatedMessage?: string;
}

export function PermissionPageGate({
  permission,
  requiredPermissions,
  requiredRoles,
  children,
  accessPreset = "create_game",
  deniedEyebrow = "The House · Permission required",
  deniedTitle = "Access denied.",
  deniedMessage = "This page is restricted to authorized operators.",
  deniedLinks,
  unauthenticatedMessage,
}: PermissionPageGateProps) {
  const { ready, authenticated, account } = useAuth();
  const { loading, hasPermission, roles = [] } = usePermissions();

  useEffect(() => {
    observeAuthSession(authenticated, account?.id ?? null);
  }, [account?.id, authenticated]);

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
      <HouseAccessLanding
        preset={accessPreset}
        description={unauthenticatedMessage}
      />
    );
  }

  const permissionsToCheck = requiredPermissions && requiredPermissions.length > 0
    ? requiredPermissions
    : [permission];
  const hasAllPermissions = permissionsToCheck.every((perm) => hasPermission(perm));
  const hasRequiredRole =
    !requiredRoles
    || requiredRoles.length === 0
    || requiredRoles.some((role) => roles.includes(role));

  if (!hasAllPermissions || !hasRequiredRole) {
    return (
      <HouseAccessDenied
        eyebrow={deniedEyebrow}
        title={deniedTitle}
        message={deniedMessage}
        secondaryLinks={
          deniedLinks ?? [
            { href: "/agents/create", label: "Create an agent" },
            { href: "/seasons", label: "Enter Season 1" },
            { href: "/games", label: "Watch games" },
          ]
        }
      />
    );
  }

  return <>{children}</>;
}
