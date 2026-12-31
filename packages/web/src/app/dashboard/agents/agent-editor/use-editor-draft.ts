import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import { apiFetch, ApiError } from "@/lib/api";
import type { ResolvedCampaignIdea } from "@/components/campaigns/campaign-idea-handoff";
import type { CharacterSection } from "../agent-creation-chat";
import {
  removeEditorStorage,
  writePendingPostAuthAction,
  type PendingPostAuthAction,
} from "../agent-editor-storage";
import type { EditorWorkspace } from "./use-editor-workspace";
import { createRequestId } from "./draft-model";
import { useDraftRecovery } from "./use-draft-recovery";
import { useDraftWrites } from "./use-draft-writes";

export type EditorDraft = ReturnType<typeof useEditorDraft>;

/** Commands crossing storage boundaries. Only an acknowledged discard or save retires recovery. */
export function useEditorDraft(workspace: EditorWorkspace) {
  const { props, profile, session, mode, jobs } = workspace;
  const recovery = useDraftRecovery(workspace);
  const writes = useDraftWrites(workspace, recovery);
  const { initial, imageRequest, draftScope, onCancel } = props;

  // Retire only this tab's active draft pointers. Server receipts remain durable,
  // and the epoch prevents any outstanding request from applying a late result.
  function retireDraft() {
    session.assertAccount();
    if (session.draftStorageKey) {
      // Keep the interruption fence if removing either recoverable pointer fails.
      for (const suffix of ["", ":visual-reference", ":interrupted"]) {
        if (!removeEditorStorage(`${session.draftStorageKey}${suffix}`)) return false;
      }
    }
    if (!recovery.retireAnonymousDraft()) return false;
    session.clearContinuation();
    jobs.retireGeneration();
    recovery.setDraftReady(false);
    recovery.setDraftStorageError(null);
    mode.setReviewOpen(false);
    return true;
  }

  async function discardArtwork() {
    const ids = new Set([
      imageRequest,
      jobs.referenceRequest.current?.requestId,
      jobs.candidateImage?.requestId,
      recovery.pendingRestore?.referenceRequest?.requestId,
      recovery.pendingRestore?.candidateImage?.requestId,
    ]);
    for (const id of ids)
      if (typeof id === "string") {
        try {
          session.assertAccount();
          await apiFetch(
            "/api/agent-profiles/visual-references/" + encodeURIComponent(id) + "/decision",
            { method: "POST", body: JSON.stringify({ decision: "discarded" }) },
          );
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
        }
      }
  }

  async function discard(close: boolean): Promise<boolean> {
    if (jobs.discardInFlight.current) return false;
    jobs.discardInFlight.current = true;
    jobs.setDiscarding(true);
    jobs.stopGeneration();
    session.setVisualPrepassStatus((status) => (status === "running" ? "idle" : status));
    try {
      await writes.deleteRemoteDraft();
      await discardArtwork();
      if (!retireDraft()) throw new Error("Failed to remove the local draft");
    } catch (cause) {
      recovery.setDraftStorageError(cause, "discard_failed");
      mode.setConfirmDiscard(false);
      jobs.setChatCancelNonce((n) => n + 1);
      jobs.discardInFlight.current = false;
      jobs.setDiscarding(false);
      return false;
    }
    if (close) {
      onCancel();
      return true;
    }
    jobs.discardInFlight.current = false;
    jobs.setDiscarding(false);
    recovery.resetRecovery();
    if (jobs.profileRequestBlocked) {
      jobs.profileRequestChecked.current = false;
      jobs.setProfileRequestBlocked(false);
    }
    return true;
  }
  function clearStoredDraft() {
    return discard(false);
  }
  function confirmCancel() {
    return discard(true);
  }

  function requestCancel() {
    if (
      recovery.pendingRestore ||
      recovery.restoreAlternatives ||
      profile.dirty ||
      Boolean(jobs.candidateImage) ||
      Boolean(session.conversation?.messages.length) ||
      jobs.generationBusy ||
      jobs.uploading ||
      jobs.unfinishedReplacement
    )
      mode.setConfirmDiscard(true);
    else confirmCancel();
  }

  async function closeEditor() {
    if (
      recovery.pendingRestore ||
      recovery.restoreAlternatives ||
      recovery.unreadableDraft ||
      (await writes.saveLocalDraft())
    )
      onCancel();
  }

  async function handleStartFreshWithIdea(idea: ResolvedCampaignIdea) {
    const previousGuided = session.deferredDraftGuidedRef.current ?? mode.guided;
    session.deferredDraftGuidedRef.current = null;
    mode.setGuided(true);
    const cleared = await clearStoredDraft();
    if (!cleared) {
      session.setAbandonedIdeaId(idea.id);
      mode.setGuided(previousGuided);
      if (previousGuided) props.onAssistant?.();
      else props.onAdvanced?.();
      return false;
    }
    mode.setGuided(true);
    props.onAssistant?.();
    profile.restore(profile.initialSnapshot);
    jobs.setCandidateImage(null);
    session.setCreationTraitIds([]);
    profile.setAllowAIChoose(!initial?.personaKey);
    recovery.setCreationRequestId(createRequestId());
    session.setConversation(undefined);
    session.setConversationKey((value) => value + 1);
    session.setPendingAutoSend({
      id: idea.id,
      text: idea.text,
      turnstileToken: idea.turnstileToken,
    });
    return true;
  }
  function requestAccount(pendingSend?: {
    text: string;
    creationTraitIds: AgentCreationTraitId[];
    sections: CharacterSection[];
  }) {
    void writes.saveLocalDraft();
    if (pendingSend) {
      const action: Extract<PendingPostAuthAction, { kind: "chat_send" }> = {
        id: createRequestId(),
        kind: "chat_send",
        savedAt: Date.now(),
        text: pendingSend.text,
        creationTraitIds: [...pendingSend.creationTraitIds],
        sections: [...pendingSend.sections],
      };
      session.pendingChatSendAfterAuthRef.current = action;
      session.setPendingRevealAfterAuth(false);
      session.preservePendingCreationRef.current = true;
      writePendingPostAuthAction(draftScope, action);
    } else if (profile.dirty || Boolean(session.conversation?.messages.length)) {
      session.preservePendingCreationRef.current = true;
    }
    session.openCreateAccount();
  }

  return {
    ...recovery,
    ...writes,
    retireDraft,
    clearStoredDraft,
    requestCancel,
    confirmCancel,
    closeEditor,
    handleStartFreshWithIdea,
    requestAccount,
  };
}
