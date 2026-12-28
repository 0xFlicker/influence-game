import { useEffect, useRef, useState } from "react";
import { apiFetch, ApiError, type CharacterImageDraft } from "@/lib/api";
import {
  AGENT_EDITOR_DRAFT_VERSION,
  readEditorStorage,
  removeEditorStorage,
  writeEditorStorage,
} from "../agent-editor-storage";
import type { AgentGeneration } from "../agent-generations";
import type { EditorWorkspace } from "./use-editor-workspace";
import { createRequestId, editorTiming, parseReferenceRequest } from "./draft-model";
import { hasSuggestedPortrait, selectArtwork } from "./profile-model";
import type { EditorDraft } from "./use-editor-draft";

function referenceConnectionLost(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) ||
    (error instanceof ApiError && [500, 502, 503, 504].includes(error.status))
  );
}

export type EditorArtwork = ReturnType<typeof useArtwork>;

export function useArtwork(
  { props: { initial, draftScope, imageRequest }, profile, session, mode, jobs }: EditorWorkspace,
  draft: EditorDraft,
) {
  const { referenceEpoch, setReferenceError, setCandidateImage } = jobs;
  const { accountChanged } = session;
  const {
    fullBodyReferenceUrl,
    explicitAvatarUrl: avatarUrl,
    name,
    personaKey,
    visualDesign,
    performanceInstructions,
  } = profile.currentSnapshot;

  const [cancellingImage, setCancellingImage] = useState(false);
  const candidateSuggestedArtwork = hasSuggestedPortrait(jobs.candidateImage)
    ? jobs.candidateImage
    : null;
  const suggestedArtwork = mode.focusedEntry ? candidateSuggestedArtwork : null;
  const candidateBriefChanged =
    jobs.candidateImage?.basedOn &&
    (jobs.candidateImage.basedOn.name !== name ||
      (jobs.candidateImage.basedOn.personaKey ?? "") !== (personaKey ?? "") ||
      (jobs.candidateImage.basedOn.visualDesign ?? "") !== (visualDesign ?? "") ||
      jobs.candidateImage.basedOn.performanceInstructions !== performanceInstructions);

  const decisionPending = useRef(false);
  async function decideCandidate(
    decision: "selected" | "discarded",
    useSuggested = false,
    candidateOverride: CharacterImageDraft | null = jobs.candidateImage,
    options?: { submitDirectlyOnCrop?: boolean },
  ) {
    const result = candidateOverride;
    if (!result || decisionPending.current) return false;
    decisionPending.current = true;
    const epoch = referenceEpoch.current;
    try {
      session.assertAccount();
      // Persist selection first so another tab cannot silently replace this decision.
      if (draft.pendingRestore || draft.draftConflicts.length)
        throw new Error("Resolve the saved draft before selecting artwork.");
      const selected =
        decision === "selected"
          ? selectArtwork(result, profile.currentSnapshot, useSuggested)
          : null;
      await draft.persistRemote({
        version: AGENT_EDITOR_DRAFT_VERSION,
        savedAt: new Date().toISOString(),
        base: profile.initialSnapshot,
        current: selected ?? profile.currentSnapshot,
        baseContentRevisionId: draft.baseContentRevisionId,
        creationRequestId: draft.creationRequestId,
        guided: mode.guided,
        conversation: session.conversation,
        ...(selected ? {} : { referenceRequest: null, candidateImage: null }),
      });
      if (epoch !== referenceEpoch.current) return false;
      session.assertAccount();
      await apiFetch(
        "/api/agent-profiles/visual-references/" +
          encodeURIComponent(result.requestId) +
          "/decision",
        { method: "POST", body: JSON.stringify({ decision }) },
      );
      if (epoch !== referenceEpoch.current || accountChanged()) return false;
      jobs.generations.retire(result.requestId, "reference");
      if (selected) {
        const {
          fullBodyReferenceUrl,
          headPosition,
          headSuggestion,
          explicitAvatarUrl,
          portraitCrop,
        } = selected;
        profile.update({
          fullBodyReferenceUrl,
          headPosition,
          headSuggestion,
          explicitAvatarUrl,
          portraitCrop,
        });
        if (!useSuggested) {
          mode.setPortraitEditor({
            sourceUrl: result.fullBodyReferenceUrl,
            continueToSubmission: options?.submitDirectlyOnCrop
              ? true
              : (mode.isEditing && !mode.focusedEntry) || !mode.isEditing,
            submitDirectlyOnApply: Boolean(options?.submitDirectlyOnCrop),
          });
        }
      }
      setCandidateImage(null);
      return true;
    } catch (cause) {
      if (epoch !== referenceEpoch.current) return false;
      setReferenceError(
        cause,
        decision === "selected" ? "artwork_select_failed" : "artwork_discard_failed",
      );
      return false;
    } finally {
      decisionPending.current = false;
    }
  }
  const initialImageRead = useRef(false);
  useEffect(() => {
    if (
      !imageRequest ||
      initialImageRead.current ||
      !draft.remoteReady ||
      !draft.draftReady ||
      draft.pendingRestore ||
      draft.restoreAlternatives
    )
      return;
    initialImageRead.current = true;
    const epoch = referenceEpoch.current;
    void apiFetch<{
      status: string;
      stage: string;
      result: CharacterImageDraft | null;
      error: string | null;
      errorCode: string | null;
      retryable: boolean;
    }>("/api/agent-profiles/visual-references/" + encodeURIComponent(imageRequest))
      .then((job) => {
        if (epoch !== referenceEpoch.current || accountChanged()) return;
        if (job.status === "ready") setCandidateImage(job.result);
        else if (job.status === "failed")
          setReferenceError(
            new ApiError(
              409,
              job.error ?? "Image preparation failed",
              job.errorCode ?? undefined,
              job.retryable,
            ),
          );
      })
      .catch((cause) => {
        if (epoch === referenceEpoch.current) setReferenceError(cause);
      });
  }, [
    imageRequest,
    draft.remoteReady,
    draft.draftReady,
    draft.pendingRestore,
    draft.restoreAlternatives,
    setReferenceError,
    referenceEpoch,
    accountChanged,
    setCandidateImage,
  ]);
  async function retrySelectedJob(id = imageRequest) {
    if (!id) return;
    jobs.setReferenceBusy(true);
    jobs.setReferencePreviewUrl(null);
    jobs.setReferenceStage("starting");
    jobs.setReferenceStartedAt(null);
    setReferenceError(null);
    const epoch = ++referenceEpoch.current;
    try {
      session.assertAccount();
      await apiFetch("/api/agent-profiles/visual-references/" + encodeURIComponent(id) + "/retry", {
        method: "POST",
        signal: AbortSignal.timeout(editorTiming.referenceCommandMs),
      }).catch((error: unknown) => {
        if (epoch !== referenceEpoch.current || !referenceConnectionLost(error)) throw error;
        jobs.setReferenceChecking(true);
      });
      if (epoch !== referenceEpoch.current || accountChanged()) return;
      // A failed job stopped activity polling. Reload its new state so the player can cancel it.
      jobs.generations.refresh();
      const result = await jobs.observeReference(id, epoch);
      if (result) jobs.acceptReferenceResult(result);
    } catch (cause) {
      if (epoch === referenceEpoch.current) setReferenceError(cause);
    } finally {
      if (epoch === referenceEpoch.current) jobs.setReferenceBusy(false);
    }
  }
  async function cancelImageInline(row: AgentGeneration) {
    if (cancellingImage) return;
    setCancellingImage(true);
    try {
      session.assertAccount();
      await apiFetch("/api/agent-profiles/generations/" + encodeURIComponent(row.id) + "/cancel", {
        method: "POST",
        body: JSON.stringify({ source: row.source }),
        signal: AbortSignal.timeout(editorTiming.referenceCommandMs),
      });
      await cancelGeneration(row);
    } catch (error) {
      setReferenceError(error, "generation_cancel_failed");
      jobs.generations.refresh();
    } finally {
      setCancellingImage(false);
    }
  }

  async function cancelGeneration(row: AgentGeneration) {
    jobs.generations.retire(row.id, row.source);
    const activeId =
      jobs.referenceObservation.current?.requestId ??
      jobs.referenceRequest.current?.requestId ??
      jobs.candidateImage?.requestId ??
      imageRequest;
    if (row.source !== "reference" || row.id !== activeId) return;
    ++referenceEpoch.current;
    jobs.referenceObservation.current?.controller.abort();
    jobs.setReferencePreviewUrl(null);
    jobs.clearReferencePointer();
    jobs.setReferenceBusy(false);
    jobs.setReferenceChecking(false);
    setCandidateImage(null);
    jobs.setUnfinishedReplacement(false);
    jobs.setGenerationDeadline(null);
    setReferenceError(null);
  }
  async function reviewGeneration(row: AgentGeneration) {
    const epoch = referenceEpoch.current;
    try {
      const job = await apiFetch<{
        status: string;
        result: CharacterImageDraft | null;
      }>("/api/agent-profiles/visual-references/" + encodeURIComponent(row.id));
      if (epoch !== referenceEpoch.current || accountChanged()) return;
      if (job.status !== "ready" || !job.result)
        throw new ApiError(409, "Artwork changed", "artwork_changed");
      setCandidateImage(job.result);
    } catch (cause) {
      if (epoch !== referenceEpoch.current) return;
      setReferenceError(cause);
    }
  }
  async function generateReference(
    refined?: {
      name: string;
      personaKey: string;
      performanceInstructions: string;
      visualDesign: string;
    },
    operation: "create" | "edit" = fullBodyReferenceUrl || avatarUrl ? "edit" : "create",
  ) {
    if (session.anonymous) {
      const targetVisualDesign = (refined?.visualDesign ?? visualDesign ?? "").trim() || null;

      session.rememberVisualReveal(
        { creationTraitIds: session.creationTraitIds, visualNote: "" },
        targetVisualDesign,
      );
      draft.requestAccount();
      return false;
    }
    if (
      draft.unreadableDraft ||
      draft.pendingRestore ||
      draft.draftConflicts.length ||
      accountChanged()
    ) {
      setReferenceError("draft_conflict");
      return false;
    }
    if (jobs.imageGenerationBlocked) {
      session.setRevealStageOpen(false);
      jobs.generations.refresh();
      return false;
    }
    if (!draft.remoteReady || draft.remoteBlocked.current) {
      setReferenceError("draft_load_failed");
      return false;
    }
    const epoch = ++referenceEpoch.current;
    jobs.setReferenceBusy(true);
    jobs.setReferenceStage("starting");
    jobs.setReferenceStartedAt(null);
    setReferenceError(null);
    const referenceStorageKey = `${session.draftStorageKey}:visual-reference`;
    const saved = readEditorStorage(referenceStorageKey);
    let pending = jobs.referenceRequest.current;
    if (saved.ok && saved.value && !pending) {
      const parsed = parseReferenceRequest(saved.value, draftScope, initial?.id);
      if (!parsed) {
        setReferenceError("draft_unreadable");
        jobs.setReferenceBusy(false);
        jobs.setGenerationDeadline(null);
        jobs.setUnfinishedReplacement(true);
        return;
      }
      pending = parsed;
    }
    const request = pending ?? {
      agentId: initial?.id,
      draftScope,
      operation,
      requestId: createRequestId(),
      name,
      personaKey: personaKey ?? "",
      avatarUrl: avatarUrl ?? null,
      fullBodyReferenceUrl,
      performanceInstructions,
      visualDesign: visualDesign ?? "",
      ...refined,
    };
    jobs.setReferenceRequest(request);
    const requestPath =
      "/api/agent-profiles/visual-references/" + encodeURIComponent(request.requestId);
    jobs.setReferencePreviewUrl(null);
    if (!writeEditorStorage(referenceStorageKey, JSON.stringify(request)))
      draft.setDraftStorageError("draft_local_unavailable");
    try {
      await draft.persistRemote({
        version: AGENT_EDITOR_DRAFT_VERSION,
        savedAt: new Date().toISOString(),
        base: profile.initialSnapshot,
        current: profile.latestSnapshotRef.current,
        creationRequestId: draft.creationRequestId,
        baseContentRevisionId: draft.baseContentRevisionId,
        referenceRequest: request,
        generationDeadline: jobs.generationDeadline,
      });
      if (epoch !== referenceEpoch.current || accountChanged()) return false;
      const existing = pending
        ? await apiFetch<{ status: string }>(requestPath, {
            signal: AbortSignal.timeout(editorTiming.referenceReadMs),
          }).catch((cause) => {
            if (cause instanceof ApiError && cause.status === 404) return null;
            throw cause;
          })
        : null;
      if (epoch !== referenceEpoch.current || accountChanged()) return false;
      if (!existing || existing.status === "failed") {
        await apiFetch(
          existing?.status === "failed"
            ? requestPath + "/retry"
            : "/api/agent-profiles/visual-reference",
          {
            method: "POST",
            body: JSON.stringify(request),
            signal: AbortSignal.timeout(editorTiming.referenceCommandMs),
          },
        ).catch((error: unknown) => {
          if (epoch !== referenceEpoch.current || !referenceConnectionLost(error)) throw error;
          jobs.setReferenceChecking(true);
        });
      }
      if (epoch !== referenceEpoch.current || accountChanged()) return false;
      jobs.generations.refresh();
      const result = await jobs.observeReference(request.requestId, epoch);
      if (!result) return false;
      if (epoch !== referenceEpoch.current) return;
      jobs.acceptReferenceResult(result);
      return true;
    } catch (error) {
      if (epoch !== referenceEpoch.current) return;
      jobs.setGenerationDeadline(null);
      jobs.setReferencePreviewUrl(null);
      jobs.setUnfinishedReplacement(true);
      if (error instanceof ApiError && error.code === "generation_exhausted") {
        removeEditorStorage(referenceStorageKey);
        jobs.setReferenceRequest(null);
      }
      if (error instanceof ApiError && error.code === "generation_pending")
        jobs.generations.refresh();
      setReferenceError(error);
      return false;
    } finally {
      if (epoch === referenceEpoch.current) jobs.setReferenceBusy(false);
    }
  }

  return {
    suggestedArtwork,
    candidateSuggestedArtwork,
    candidateBriefChanged,
    decideCandidate,
    generateReference,
    retrySelectedJob,
    cancelGeneration,
    cancelImageInline,
    cancellingImage,
    reviewGeneration,
  };
}
