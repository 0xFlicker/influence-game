"use client";

import { useAuth } from "@/hooks/use-auth";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import {
  HouseAccessLanding,
  type HouseAccessPreset,
} from "@/components/auth/house-access-landing";

export function AuthGate({
  children,
  preset = "dashboard",
}: {
  children: React.ReactNode;
  preset?: HouseAccessPreset;
}) {
  const { ready, authenticated } = useAuth();

  if (!ready) {
    return (
      <div className="mx-auto max-w-2xl py-8">
        <HouseColdStartState
          compact
          eyebrow="Your account"
          title="Opening your House account…"
          detail="Checking your session."
          wakingDetail="The House rests between visits. Waking your account — usually ready in about 15 seconds."
        />
      </div>
    );
  }

  if (!authenticated) {
    return <HouseAccessLanding preset={preset} />;
  }

  return <>{children}</>;
}
