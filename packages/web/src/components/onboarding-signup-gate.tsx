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
        className="mx-auto w-full max-w-xl px-4 py-6 sm:px-6 sm:py-10"
      >
      <div className="mb-5 space-y-2 text-center">
        <p className="text-xs font-medium uppercase tracking-[0.16em] text-amber-200/80">
          {archetypeLabel ? `${archetypeLabel} · Ready for artwork` : "Ready for artwork"}
        </p>
        <h2 className="text-2xl font-semibold tracking-tight text-amber-50 sm:text-3xl">
          Bring {displayName} into The House
        </h2>
        <p className="text-sm leading-6 text-white/70">
          Create a free account (or sign in) to generate {displayName}&apos;s full-body portrait and enter Season 1.
        </p>
        <div
          role="status"
          aria-live="polite"
          className="inline-flex items-center gap-2 rounded-full border border-violet-300/25 bg-violet-400/10 px-3 py-1 text-xs text-violet-100/90"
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
        <div className="influence-panel flex flex-col gap-3 rounded-xl p-6 text-center">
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
            className="influence-button-secondary min-h-11 rounded-lg px-4 text-sm"
          >
            Sign in to existing account
          </button>
        </div>
      )}

      <div className="mt-4 flex justify-center">
        <button
          type="button"
          onClick={onBackToLook}
          className="min-h-11 px-3 text-sm text-white/70 underline-offset-4 hover:text-white hover:underline"
        >
          ← Back to visual tags
        </button>
      </div>
      </section>
    </div>
  );
}
