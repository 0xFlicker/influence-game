"use client";

import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import {
  HouseAccessDenied,
  HouseAccessLanding,
  type HouseAccessPreset,
  type HouseAccessSecondaryLink,
} from "@/components/auth/house-access-landing";

interface PermissionPageGateProps {
  permission: string;
  children: React.ReactNode;
  accessPreset?: HouseAccessPreset;
  deniedTitle?: string;
  deniedMessage?: string;
  deniedLinks?: ReadonlyArray<HouseAccessSecondaryLink>;
  unauthenticatedMessage?: string;
}

export function PermissionPageGate({
  permission,
  children,
  accessPreset = "create_game",
  deniedTitle = "Access denied.",
  deniedMessage = "This page is restricted to authorized operators.",
  deniedLinks,
  unauthenticatedMessage,
}: PermissionPageGateProps) {
  const { ready, authenticated } = useAuth();
  const { loading, hasPermission } = usePermissions();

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

  if (!hasPermission(permission)) {
    return (
      <HouseAccessDenied
        eyebrow="The House · Permission required"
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
