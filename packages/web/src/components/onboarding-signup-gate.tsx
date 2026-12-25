"use client";

import { AuthenticationWrapper } from "@/components/authentication-wrapper";
import type { ManagedAuthMode } from "@/components/clerk-password-flow";
import { useAuth } from "@/hooks/use-auth";
import { isLayeredAuthE2EAdapterEnabled } from "@/lib/e2e-layered-auth";
import { useRuntimeConfig } from "@/lib/runtime-config";

export type VisualPrepassStatus = "idle" | "running" | "ready" | "error";

export function OnboardingSignupGate({
  characterName,
  archetypeLabel,
  visualPrepassStatus,
  visualPrepassError,
  onBackToLook,
  onComplete,
}: {
  characterName: string;
  archetypeLabel?: string;
  visualPrepassStatus: VisualPrepassStatus;
  visualPrepassError?: string | null;
  onBackToLook: () => void;
  onComplete: () => void;
}) {
  const { MANAGED_AUTH_MODE, CLERK_PUBLISHABLE_KEY } = useRuntimeConfig();
  const { openCreateAccount, openSignIn } = useAuth();
  const hasInlineClerkProvider =
    Boolean(CLERK_PUBLISHABLE_KEY?.trim()) || isLayeredAuthE2EAdapterEnabled();
  const managedAuthMode: ManagedAuthMode | "disabled" =
    hasInlineClerkProvider &&
    (MANAGED_AUTH_MODE === "full" || MANAGED_AUTH_MODE === "existing-only")
      ? MANAGED_AUTH_MODE
      : "disabled";
  const displayName = characterName.trim() || "your contestant";

  return (
    <div
      className="min-h-[calc(100dvh-84px)] w-full bg-cover bg-center bg-no-repeat"
      style={{
        backgroundImage:
          'linear-gradient(180deg, rgba(11, 9, 13, 0.78), rgba(16, 13, 9, 0.94)), url("/onboarding/hall-stage-bg.webp")',
      }}
    >
      <section
        aria-label="Create account to generate artwork"
        data-onboarding-signup-gate
        className="mx-auto w-full max-w-[28.5rem] px-3 py-2 sm:px-5 sm:py-5"
      >
      <div className="mb-2 space-y-0.5 text-center sm:mb-3 sm:space-y-1">
        <p className="text-[10px] font-medium uppercase leading-3.5 tracking-[0.12em] text-amber-200/80 sm:text-[11px] sm:leading-4 sm:tracking-[0.16em]">
          {archetypeLabel ? `${archetypeLabel} · Ready for artwork` : "Ready for artwork"}
        </p>
        <h2 className="text-lg font-semibold leading-6 tracking-tight text-amber-50 sm:text-2xl sm:leading-8">
          Bring {displayName} into The House
        </h2>
        <p className="text-xs leading-4 text-white/70 sm:text-sm sm:leading-5">
          Create a free account (or sign in) to generate {displayName}&apos;s portrait and enter Season 1.
        </p>
        <div
          role="status"
          aria-live="polite"
          className="inline-flex items-center gap-1.5 rounded-full border border-amber-200/25 bg-black/35 px-2.5 py-0.5 text-[10px] leading-3.5 text-amber-100/90 sm:gap-2 sm:px-3 sm:py-1 sm:text-xs sm:leading-4"
        >
          {visualPrepassStatus === "running" && (
            <>
              <span
                aria-hidden="true"
                className="size-2 animate-pulse rounded-full bg-amber-200 motion-reduce:animate-none"
              />
              Preparing {displayName}&apos;s visual brief &amp; opening The House…
            </>
          )}
          {visualPrepassStatus === "ready" && (
            <>
              <span aria-hidden="true" className="size-2 rounded-full bg-emerald-300" />
              Visual brief ready — artwork starts as soon as you&apos;re in
            </>
          )}
          {visualPrepassStatus === "error" && (
            <span className="text-amber-200">
              {visualPrepassError || "Visual brief will retry once you sign in."}
            </span>
          )}
          {visualPrepassStatus === "idle" && (
            <span>Artwork starts automatically after you sign in.</span>
          )}
        </div>
      </div>

      {hasInlineClerkProvider ? (
        <AuthenticationWrapper
          managedAuthMode={managedAuthMode}
          presentation="inline"
          initialIntent="create_account"
          optimisticSignupForm
          onInlineComplete={onComplete}
        />
      ) : (
        <div className="house-auth-panel flex flex-col gap-3 rounded-2xl p-5 text-center shadow-2xl">
          <button
            type="button"
            onClick={() => openCreateAccount()}
            className="influence-button-primary min-h-11 rounded-lg px-4 text-sm font-medium"
          >
            Create a free account
          </button>
          <button
            type="button"
            onClick={() => openSignIn()}
            className="influence-button-secondary min-h-11 rounded-lg px-4 text-sm font-medium"
          >
            Sign in to existing account
          </button>
        </div>
      )}

      <div className="mt-3 flex justify-center">
        <button
          type="button"
          onClick={onBackToLook}
          className="min-h-10 px-3 text-sm text-white/70 underline-offset-4 hover:text-amber-50 hover:underline"
        >
          ← Back to visual tags
        </button>
      </div>
      </section>
    </div>
  );
}
