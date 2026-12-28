import { useEffect, useEffectEvent } from "react";
import { AgentIssueNotice, type AgentIssue } from "../agent-issue";
import { removeEditorStorage } from "../agent-editor-storage";
import type { EditorWorkspace } from "./use-editor-workspace";
import type { EditorDraft } from "./use-editor-draft";
import type { EditorArtwork } from "./use-artwork";
import type { EditorSubmission } from "./use-submission";
import styles from "../agent-workspace.module.css";

export type EditorStatus = ReturnType<typeof useEditorStatus>;

/** Route recovery to the operation that failed. Checking a job never starts a new one. */
export function useEditorStatus(
  {
    props: { initial, draftScope, imageRequest },
    session,
    mode,
    profile: {
      currentSnapshot: { fullBodyReferenceUrl, explicitAvatarUrl: avatarUrl },
      headConfirmationRequired,
    },
    jobs,
  }: EditorWorkspace,
  draft: EditorDraft,
  { retrySelectedJob, generateReference, cancellingImage, cancelImageInline }: EditorArtwork,
  { submitDraft }: EditorSubmission,
) {
  const { referenceRequestId } = jobs;
  const draftSyncIssue =
    draft.draftStorageError &&
    ["draft_load_failed", "draft_failed"].includes(draft.draftStorageError.code)
      ? draft.draftStorageError
      : null;
  const activeIssue =
    (draft.draftStorageError?.code !== "draft_local_unavailable" && !draftSyncIssue
      ? draft.draftStorageError
      : null) ??
    jobs.saveError ??
    jobs.generations.error ??
    jobs.referenceError ??
    jobs.aiError ??
    jobs.generationNotice ??
    (draftSyncIssue ? null : draft.draftStorageError);
  function recoverIssue(issue: AgentIssue) {
    if (issue.code === "draft_load_failed") {
      draft.retryRead();
      return;
    }
    if (issue.code === "generations_load_failed") {
      jobs.generations.refresh();
      return;
    }
    if (issue.recovery === "discard") {
      mode.setReviewOpen(false);
      mode.setConfirmDiscard(true);
      return;
    }
    if (issue.recovery === "reload") {
      window.location.reload();
      return;
    }
    if (issue.recovery === "sign_in") {
      draft.requestAccount();
      return;
    }
    if (issue.scope === "draft") {
      void draft.saveLocalDraft();
      return;
    }
    if (issue.scope === "save") {
      void submitDraft();
      return;
    }
    if (issue.scope === "artwork") {
      void (imageRequest ? retrySelectedJob() : generateReference());
    }
  }
  const draftSyncNotice = draftSyncIssue && (
    <section className={styles.inlineRecovery} aria-label="Draft sync">
      <p role="status">Draft sync is unavailable. Your edits are still in this tab.</p>
      <button type="button" onClick={() => recoverIssue(draftSyncIssue)}>
        Retry sync
      </button>
    </section>
  );
  const issueNotice = activeIssue && (
    <AgentIssueNotice
      issue={activeIssue}
      onAction={
        mode.reviewOpen && activeIssue.scope === "save" && activeIssue.recovery === "retry"
          ? undefined
          : () => recoverIssue(activeIssue)
      }
      agentId={initial?.id}
      requestId={referenceRequestId ?? imageRequest}
    />
  );

  const moderationState = initial?.ownerContent?.reviewState ?? initial?.reviewState;
  const moderationLabel =
    moderationState === "accepted" || !initial?.ownerContent?.submitted
      ? null
      : initial.ownerContent.submitted.disposition === "rejected"
        ? "Changes need revision"
        : moderationState === "reviewing"
          ? "Reviewing"
          : moderationState === "held"
            ? "Held for moderation"
            : null;
  const currentGeneration = jobs.generations.rows.find((row) =>
    initial?.id ? row.agentId === initial.id : row.draftScope === draftScope,
  );
  const activeImageGeneration = jobs.generations.rows.find(
    (row) =>
      (row.status === "queued" || row.status === "running") &&
      (initial?.id ? row.agentId === initial.id : row.draftScope === draftScope),
  );
  const blockingImage = !jobs.generations.error
    ? jobs.generations.rows.find((row) => row.blocksGeneration)
    : undefined;
  const referenceStatusId =
    referenceRequestId ??
    imageRequest ??
    (currentGeneration?.source === "reference" ? currentGeneration.id : undefined);
  const canCheckImage =
    !!referenceStatusId &&
    (jobs.referenceError?.code === "artwork_status_unknown" ||
      jobs.referenceError?.code === "artwork_recovery_required");
  const stoppedImage =
    currentGeneration?.source === "reference" && currentGeneration.status === "stopped"
      ? currentGeneration
      : undefined;
  const canRetryImage =
    !canCheckImage &&
    !jobs.imageGenerationBlocked &&
    !jobs.referenceBusy &&
    (!!stoppedImage || (!!referenceRequestId && !!jobs.referenceError));
  const canStartNewImage =
    jobs.referenceError?.code === "artwork_recovery_required" &&
    !jobs.imageGenerationBlocked &&
    !jobs.referenceBusy;
  const checkOnReconnect = useEffectEvent(jobs.checkImageStatus);
  useEffect(() => {
    if (!referenceStatusId || jobs.referenceError?.code !== "artwork_status_unknown") return;
    const reconnect = () => void checkOnReconnect(referenceStatusId);
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [referenceStatusId, jobs.referenceError?.code]);
  const imageStatus = jobs.referenceChecking
    ? "Checking your image request…"
    : jobs.referenceError?.code === "artwork_recovery_required"
      ? "Image generation stopped. We couldn’t confirm the provider’s result. You can keep editing."
      : canCheckImage
        ? "We couldn’t confirm whether your image finished. You can keep editing."
        : blockingImage?.status === "running"
          ? "Your image is still generating. You can keep editing."
          : blockingImage
            ? "An image request is waiting to start. You can keep editing."
            : canRetryImage
              ? "Image generation stopped. Your draft is still here. You can keep editing."
              : null;
  const inlineImage = imageStatus && (
    <section className={styles.inlineRecovery} aria-label="Image generation">
      <p role="status">{imageStatus}</p>
      {canCheckImage && (
        <button
          type="button"
          disabled={jobs.referenceChecking}
          onClick={() => void jobs.checkImageStatus(referenceStatusId!)}
        >
          Check status
        </button>
      )}
      {canRetryImage && (
        <button
          type="button"
          disabled={draft.draftRecovering || !!draft.pendingRestore}
          onClick={() =>
            void (stoppedImage ? retrySelectedJob(stoppedImage.id) : generateReference())
          }
        >
          Retry image
        </button>
      )}
      {canStartNewImage && (
        <>
          <span>The earlier request may still count toward your allowance.</span>
          <button
            type="button"
            disabled={draft.draftRecovering || !!draft.pendingRestore}
            onClick={() => {
              if (
                session.draftStorageKey &&
                !removeEditorStorage(session.draftStorageKey + ":visual-reference")
              ) {
                draft.setDraftStorageError("draft_local_unavailable");
                return;
              }
              jobs.setReferenceRequest(null);
              void generateReference();
            }}
          >
            Start new image
          </button>
        </>
      )}
      {blockingImage && (
        <button
          type="button"
          disabled={cancellingImage}
          onClick={() => void cancelImageInline(blockingImage)}
        >
          {cancellingImage ? "Cancelling image…" : "Cancel image"}
        </button>
      )}
    </section>
  );
  const imageUpdating =
    jobs.referenceBusy ||
    jobs.uploading ||
    Boolean(activeImageGeneration && !jobs.referenceError && (fullBodyReferenceUrl || avatarUrl));
  const imageStage = jobs.uploading
    ? "upload"
    : jobs.referenceBusy
      ? jobs.referenceStage
      : (activeImageGeneration?.stage ?? "starting");
  const currentGenerationLabel = currentGeneration
    ? currentGeneration.status === "ready"
      ? "Image ready"
      : currentGeneration.status === "stopped"
        ? "Generation stopped"
        : currentGeneration.status === "queued"
          ? "Queued"
          : "Preparing image"
    : null;
  const activityCount =
    jobs.generations.rows.length +
    Number(Boolean(activeIssue)) +
    Number(
      Boolean(draft.pendingRestore || draft.restoreAlternatives || draft.draftConflicts.length),
    ) +
    Number(Boolean(moderationLabel)) +
    Number(headConfirmationRequired);

  return {
    draftSyncNotice,
    activeIssue,
    issueNotice,
    inlineImage,
    imageUpdating,
    imageStage,
    moderationState,
    moderationLabel,
    currentGenerationLabel,
    activityCount,
  };
}
