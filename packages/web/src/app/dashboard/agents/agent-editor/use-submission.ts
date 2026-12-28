import { useRef } from "react";
import { ApiError, type AgentProfileWriteParams, type CharacterImageDraft } from "@/lib/api";
import { agentIssue } from "../agent-issue";
import { AGENT_EDITOR_DRAFT_VERSION } from "../agent-editor-storage";
import type { EditorWorkspace } from "./use-editor-workspace";
import { selectArtwork, type EditorSnapshot } from "./profile-model";
import { createRequestId } from "./draft-model";
import type { EditorDraft } from "./use-editor-draft";
import type { EditorArtwork } from "./use-artwork";

export type EditorSubmission = ReturnType<typeof useSubmission>;

/** The review, portrait, and direct-entry flows all commit through submitDraft. */
export function useSubmission(
  { props: { onSubmit, submitLabel, draftScope }, profile, session, mode, jobs }: EditorWorkspace,
  draft: EditorDraft,
  { suggestedArtwork, candidateSuggestedArtwork, decideCandidate }: EditorArtwork,
) {
  const {
    fullBodyReferenceUrl,
    name,
    gender,
    modelPreference,
    personality,
    backstory,
    voiceId,
    strategyStyle,
    werewolfStrategyStyle,
    performanceInstructions,
    personaKey,
    visualDesign,
  } = profile.currentSnapshot;
  const saveInFlight = useRef(false);
  const artworkBlocked = Boolean(
    jobs.referenceError && ["discard", "reload"].includes(jobs.referenceError.recovery),
  );
  const entryCandidateBlocked =
    draft.draftRecovering ||
    draft.unreadableDraft ||
    Boolean(draft.pendingRestore || draft.restoreAlternatives) ||
    draft.draftConflicts.length > 0 ||
    jobs.submitting ||
    jobs.profileGenerating ||
    jobs.referenceBusy ||
    jobs.uploading ||
    artworkBlocked;
  const entryCandidateSaveDisabled = entryCandidateBlocked || profile.missingRequired.length > 0;
  const submissionBlockedExceptUpload =
    draft.draftRecovering ||
    profile.missingRequired.length > 0 ||
    draft.unreadableDraft ||
    Boolean(draft.pendingRestore) ||
    draft.draftConflicts.length > 0 ||
    jobs.submitting ||
    jobs.profileGenerating ||
    profile.requiredStrategyChangeMissing;
  const submissionBlocked = submissionBlockedExceptUpload || jobs.uploading;
  const reviewDisabled =
    submissionBlocked ||
    (!profile.dirty && !jobs.candidateImage) ||
    (jobs.referenceBusy && !fullBodyReferenceUrl);
  const revealAcceptLabel = draftScope.startsWith("create:daily_free:")
    ? "Accept & enter Season 1 →"
    : submitLabel
      ? `${submitLabel} →`
      : "Accept & save agent →";
  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (suggestedArtwork) {
      if (entryCandidateSaveDisabled) return;
      if (!profile.hasProfileChanges) {
        await submitDraft({ suggested: suggestedArtwork });
        return;
      }
      jobs.setSubmitting(true);
      try {
        if (await decideCandidate("selected", true)) mode.openReview();
      } finally {
        jobs.setSubmitting(false);
      }
      return;
    }
    if (reviewDisabled) return;
    if (jobs.candidateImage) {
      const useSuggested = Boolean(candidateSuggestedArtwork);
      jobs.setSubmitting(true);
      try {
        if (!(await decideCandidate("selected", useSuggested))) return;
      } finally {
        jobs.setSubmitting(false);
      }
      if (useSuggested) mode.openReview();
      return;
    }
    if (profile.headConfirmationRequired && fullBodyReferenceUrl) {
      mode.setPortraitEditor({
        sourceUrl: fullBodyReferenceUrl,
        continueToSubmission: !mode.focusedEntry,
      });
      return;
    }
    if (profile.artworkOnly && (!mode.focusedEntry || fullBodyReferenceUrl)) {
      await submitDraft();
      return;
    }
    mode.openReview();
  }

  async function submitDraft(
    artwork?:
      | { suggested: CharacterImageDraft }
      | {
          portrait: Pick<
            EditorSnapshot,
            "explicitAvatarUrl" | "portraitCrop" | "headPosition" | "headSuggestion"
          >;
        },
  ) {
    const suggested = artwork && "suggested" in artwork ? artwork.suggested : undefined;
    const confirmedPortrait = artwork && "portrait" in artwork ? artwork.portrait : undefined;
    if (session.anonymous) {
      draft.requestAccount();
      return;
    }
    if (session.accountChanged()) {
      jobs.setSaveError("account_changed");
      return;
    }
    if (
      saveInFlight.current ||
      jobs.discardInFlight.current ||
      jobs.profileGenerating ||
      jobs.submitting ||
      (!suggested &&
        (confirmedPortrait
          ? confirmedPortrait.headPosition?.sourceUrl !== fullBodyReferenceUrl
          : jobs.uploading || profile.headConfirmationRequired))
    )
      return;
    profile.setValidationErrors(profile.errors);
    const firstError = (
      ["name", "gender", "strategyStyle", "werewolfStrategyStyle", "personality"] as const
    ).find((field) => profile.errors[field]);
    if (firstError || !gender) {
      mode.focusField(firstError ?? "gender");
      return;
    }
    saveInFlight.current = true;
    jobs.setSubmitting(true);
    jobs.setSaveError(null);
    let completed = false;
    try {
      // The candidate decision updates React state. Save the exact selection in this request.
      const snapshot = suggested
        ? selectArtwork(suggested, profile.currentSnapshot, true)
        : { ...profile.currentSnapshot, ...confirmedPortrait };
      if (suggested && !(await decideCandidate("selected", true, suggested))) return;
      const shouldSubmitModelPreference =
        !mode.isEditing ||
        profile.modelAuthorizationTouched ||
        JSON.stringify(modelPreference) !== JSON.stringify(profile.initialSnapshot.modelPreference);
      const params: AgentProfileWriteParams = {
        ...(shouldSubmitModelPreference
          ? {
              modelPreference,
              ...(profile.acceptedMaxFrontierAnchor !== undefined
                ? { acceptedMaxFrontierAnchor: profile.acceptedMaxFrontierAnchor }
                : {}),
            }
          : {}),
        voiceId,
        name: name.trim(),
        personality: personality.trim(),
        backstory: backstory.trim(),
        strategyStyle: strategyStyle.trim(),
        werewolfStrategyStyle: werewolfStrategyStyle.trim(),
        performanceInstructions: performanceInstructions.trim(),
        fullBodyReferenceUrl: snapshot.fullBodyReferenceUrl,
        personaKey: personaKey ?? undefined,
        gender,
        avatarUrl: snapshot.explicitAvatarUrl,
        visualDesign,
        portraitCrop: snapshot.portraitCrop,
        headPosition: snapshot.headPosition,
        expectedContentRevisionId: draft.baseContentRevisionId,
      };
      const fingerprint = JSON.stringify(params);
      if (!draft.submission.current || draft.submission.current.fingerprint !== fingerprint)
        draft.submission.current = { id: createRequestId(), fingerprint };
      if (
        !(await draft.saveLocalDraft(snapshot, {
          uploadPending: false,
          selectedCandidate: Boolean(suggested),
        }))
      )
        throw new Error(
          "Save the recovery draft before submitting. Your changes are retained here.",
        );
      session.assertAccount();
      const saved = await onSubmit(
        { ...params, submissionId: draft.submission.current.id },
        { creationRequestId: draft.creationRequestId, assertAccount: session.assertAccount },
      );
      if (jobs.referenceRequest.current || (jobs.candidateImage && !suggested)) {
        const base = { ...snapshot };
        await draft.persistRemote({
          version: AGENT_EDITOR_DRAFT_VERSION,
          savedAt: new Date().toISOString(),
          base,
          current: base,
          baseContentRevisionId: saved?.latestContentRevisionId ?? draft.baseContentRevisionId,
          creationRequestId: draft.creationRequestId,
          referenceRequest: jobs.referenceRequest.current,
          candidateImage: suggested ? null : jobs.candidateImage,
          guided: mode.guided,
          conversation: session.conversation,
        });
      } else await draft.deleteRemoteDraft();
      if (!draft.retireDraft()) {
        draft.setDraftStorageError("discard_failed");
      }
      completed = true;
    } catch (error) {
      console.warn("[agent-editor] Save failed", agentIssue(error, "save").code);
      if (error instanceof ApiError && error.code === "agent_name_taken") {
        jobs.setSaveError(null);
        profile.setValidationErrors((current) => ({
          ...current,
          name: "This name is already in use.",
        }));
        mode.focusField("name");
      } else jobs.setSaveError(error);
    } finally {
      if (!completed) {
        saveInFlight.current = false;
        jobs.setSubmitting(false);
      }
    }
  }
  return {
    artworkBlocked,
    entryCandidateBlocked,
    entryCandidateSaveDisabled,
    submissionBlockedExceptUpload,
    reviewDisabled,
    revealAcceptLabel,
    handleSubmit,
    submitDraft,
  };
}
