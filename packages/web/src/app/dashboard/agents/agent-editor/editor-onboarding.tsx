import { useState } from "react";
import { OnboardingSignupGate } from "@/components/onboarding-signup-gate";
import { ContestantRevealStage } from "@/components/onboarding/contestant-reveal-stage";
import { useAuthenticatedPublicIdentity } from "@/app/providers";
import { apiFetch, ApiError, type CharacterImageDraft } from "@/lib/api";
import { getPersonaLabel } from "@/lib/personas";
import { hasSuggestedPortrait } from "./profile-model";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorMode } from "./use-editor-mode";
import type { EditorSession } from "./use-editor-session";
import type { GenerationJobs } from "./use-generation-jobs";
import type { EditorArtwork } from "./use-artwork";
import type { EditorSubmission } from "./use-submission";

export function EditorOnboarding({
  session,
  profile,
  jobs,
  artwork,
  submission,
  mode,
  revealOpen,
}: {
  session: EditorSession;
  profile: EditorProfile;
  jobs: GenerationJobs;
  artwork: EditorArtwork;
  submission: EditorSubmission;
  mode: EditorMode;
  revealOpen: boolean;
}) {
  const {
    onboardingSignupOpen,
    anonymous,
    visualPrepassStatus,
    visualPrepassError,
    clearContinuation,
    restoreVisualInputs,
    pendingVisualInputsRef,
    setOnboardingSignupOpen,
    setRevealStageOpen,
    resumeAppearance,
    assertAccount,
  } = session;
  const {
    name,
    personaKey,
    gender,
    voiceId,
    modelPreference,
    performanceInstructions,
    visualDesign,
    fullBodyReferenceUrl,
  } = profile.currentSnapshot;
  const {
    candidateImage,
    referencePreviewUrl,
    referenceStage,
    referenceError,
    saveError,
    submitting,
    referenceObservation,
    referenceRequest,
    referenceEpoch,
    setReferencePreviewUrl,
    setReferenceBusy,
    clearReferencePointer,
    generations,
    setReferenceError,
  } = jobs;
  const { revealAcceptLabel, submitDraft } = submission;
  const { decideCandidate, generateReference } = artwork;
  const { setPortraitEditor } = mode;
  const { headConfirmationRequired, selectModel, update } = profile;
  const publicIdentity = useAuthenticatedPublicIdentity();
  const revealStagePaused = publicIdentity?.publicIdentityOnboarding.state === "required";
  const [awaitingPortraitFinalize, setAwaitingPortraitFinalize] = useState(false);

  async function tryAnotherLook() {
    if (candidateImage) {
      if (!(await decideCandidate("discarded"))) return;
    } else if (referenceRequest.current) {
      const activeRequestId = referenceRequest.current.requestId;
      const epoch = ++referenceEpoch.current;
      referenceObservation.current?.controller.abort();
      setReferenceBusy(false);
      try {
        assertAccount();
        await apiFetch(
          "/api/agent-profiles/visual-references/" +
            encodeURIComponent(activeRequestId) +
            "/decision",
          { method: "POST", body: JSON.stringify({ decision: "discarded" }) },
        );
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 404)) {
          setReferenceError(cause, "artwork_discard_failed");
          return;
        }
      }
      if (epoch !== referenceEpoch.current) return;
      setReferencePreviewUrl(null);
      clearReferencePointer();
      generations.refresh();
    }
    setRevealStageOpen(false);
    resumeAppearance();
  }

  return (
    <>
      {onboardingSignupOpen && anonymous && (
        <OnboardingSignupGate
          characterName={name}
          archetypeLabel={personaKey ? getPersonaLabel(personaKey) : undefined}
          visualPrepassStatus={visualPrepassStatus}
          visualPrepassError={visualPrepassError}
          onBackToLook={() => {
            clearContinuation();
            restoreVisualInputs();
            pendingVisualInputsRef.current = null;
            setOnboardingSignupOpen(false);
          }}
          onComplete={() => {
            // The post-auth effect resumes once local and remote draft recovery settle.
          }}
        />
      )}
      {revealOpen && !anonymous && (
        <ContestantRevealStage
          characterName={name}
          archetypeLabel={personaKey ? getPersonaLabel(personaKey) : undefined}
          gender={gender}
          candidateImageUrl={
            candidateImage?.fullBodyReferenceUrl ??
            referencePreviewUrl ??
            fullBodyReferenceUrl ??
            null
          }
          referenceStage={referenceStage}
          errorMessage={referenceError?.message ?? null}
          submitErrorMessage={saveError?.message ?? null}
          acceptLabel={revealAcceptLabel}
          acceptBusy={submitting || awaitingPortraitFinalize}
          voiceId={voiceId}
          onVoiceChange={(voiceId) => update({ voiceId })}
          modelPreference={modelPreference}
          onModelPreferenceChange={selectModel}
          paused={revealStagePaused}
          onAccept={async () => {
            const acceptResolved = async (resolved: CharacterImageDraft) => {
              if (hasSuggestedPortrait(resolved)) {
                await submitDraft({ suggested: resolved });
                return;
              }
              // Head detection could not locate a clear head; open the crop dialog
              // pre-populated with a sensible default box before saving.
              setAwaitingPortraitFinalize(true);
              try {
                if (
                  await decideCandidate("selected", false, resolved, { submitDirectlyOnCrop: true })
                ) {
                  setRevealStageOpen(false);
                }
              } finally {
                setAwaitingPortraitFinalize(false);
              }
            };
            if (candidateImage) {
              await acceptResolved(candidateImage);
              return;
            }
            const inFlight = referenceObservation.current;
            if (inFlight) {
              setAwaitingPortraitFinalize(true);
              try {
                const epoch = referenceEpoch.current;
                const resolved = await inFlight.result;
                if (resolved && epoch === referenceEpoch.current) await acceptResolved(resolved);
                return;
              } finally {
                setAwaitingPortraitFinalize(false);
              }
            }
            if (headConfirmationRequired && fullBodyReferenceUrl) {
              setPortraitEditor({
                sourceUrl: fullBodyReferenceUrl,
                continueToSubmission: true,
                submitDirectlyOnApply: true,
              });
              setRevealStageOpen(false);
              return;
            }
            await submitDraft();
          }}
          onTryAnotherLook={tryAnotherLook}
          onRefineInStudio={() => {
            setRevealStageOpen(false);
          }}
          onRetryArtwork={async () => {
            setReferenceError(null);
            await generateReference(
              {
                name: name.trim() || "Contestant",
                personaKey: personaKey ?? "",
                performanceInstructions,
                visualDesign: visualDesign ?? "",
              },
              "create",
            );
          }}
        />
      )}
    </>
  );
}
