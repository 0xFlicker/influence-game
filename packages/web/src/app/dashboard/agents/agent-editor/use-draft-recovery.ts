import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { captureProductEvent } from "@/lib/product-analytics";
import { readEditorStorage, removeEditorStorage } from "../agent-editor-storage";
import { useAgentIssue } from "../agent-issue";
import type { EditorWorkspace } from "./use-editor-workspace";
import {
  canonicalDraft,
  createRequestId,
  editorTiming,
  mergeAgentDraft,
  parseStoredDraft,
  isStoredDraft,
  type StoredEditorDraft,
} from "./draft-model";
import { sameSnapshot, type DraftConflict } from "./profile-model";

export type DraftRecovery = ReturnType<typeof useDraftRecovery>;

/**
 * Local storage can restore an anonymous signup immediately. Signed-in editors
 * wait for the account version before offering a choice or applying either draft.
 */
export function useDraftRecovery({
  props: { draftScope, publicPreview = false, initial },
  profile: { initialSnapshot, currentSnapshot, dirty, restore },
  session: {
    authenticated,
    draftOwner,
    draftStorageKey,
    anonymousDraftKey,
    preservePendingCreationRef,
    incomingIdeaPrompt,
    deferredDraftGuidedRef,
    setConversation,
    setConversationKey,
    conversation,
    assertAccount,
  },
  mode: { initialGuided, setGuided },
  jobs: {
    setCandidateImage,
    resumeReference,
    setGenerationDeadline,
    setGenerationNotice,
    setUnfinishedReplacement,
  },
}: EditorWorkspace) {
  const recoveredAnonymousDraft = useRef<string | null>(null);
  // Only retire the copy actually handed off, after saving it under the account key.
  const retireAnonymousDraft = useCallback(() => {
    const original = recoveredAnonymousDraft.current;
    if (!original) return true;
    const current = readEditorStorage(anonymousDraftKey);
    if (!current.ok || (current.value === original && !removeEditorStorage(anonymousDraftKey))) {
      return false;
    }
    recoveredAnonymousDraft.current = null;
    return true;
  }, [anonymousDraftKey]);
  const [baseContentRevisionId, setBaseContentRevisionId] = useState(
    initial?.latestContentRevisionId ?? initial?.contentRevisionId ?? null,
  );
  const [creationRequestId, setCreationRequestId] = useState(createRequestId);
  const [pendingRestore, setPendingRestore] = useState<StoredEditorDraft | null>(null);
  const [restoreConflict, setRestoreConflict] = useState(false);
  const [restoreAlternatives, setRestoreAlternatives] = useState<{
    tab: StoredEditorDraft;
    account: StoredEditorDraft;
  } | null>(null);
  const [unreadableDraft, setUnreadableDraft] = useState(false);
  const [draftConflicts, setDraftConflicts] = useState<DraftConflict[]>([]);
  const [draftReady, setDraftReady] = useState(false);
  const [draftStorageError, setDraftStorageError] = useAgentIssue("draft");
  const submission = useRef<{ id: string; fingerprint: string } | undefined>(undefined);
  // A read can authorize writes only for the exact owner, scope, and baseline it loaded.
  const [draftReadVersion, setDraftReadVersion] = useState(0);
  const read = useMemo(
    () => ({ authenticated, draftOwner, draftScope, initialSnapshot, draftReadVersion }),
    [authenticated, draftOwner, draftScope, initialSnapshot, draftReadVersion],
  );
  const [completedRead, setCompletedRead] = useState<typeof read | null>(null);
  const remoteReady = !authenticated || (Boolean(draftOwner) && completedRead === read);
  const draftRecovering = authenticated && !remoteReady;
  const remoteVersion = useRef<string | null>(null);
  const remoteBlocked = useRef(false);
  const remotePath = "/api/agent-profiles/drafts/" + encodeURIComponent(draftScope);
  useEffect(() => {
    if (!authenticated || !draftOwner) return;
    let active = true;
    const controller = new AbortController();
    remoteVersion.current = null;
    remoteBlocked.current = false;
    void apiFetch<{ version: string; document: unknown } | null>(remotePath, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(editorTiming.readDraftMs)]),
    })
      .then((result) => {
        if (!active) return;
        assertAccount();
        remoteVersion.current = result?.version ?? null;
        if (preservePendingCreationRef.current) {
          // Existing-account sign-in during active creation: stay with the newly
          // created character instead of restoring or prompting for a stale DB draft.
          setCompletedRead(read);
          return;
        }
        if (result) {
          if (isStoredDraft(result.document, draftScope, initial?.id)) {
            const tabRead = draftStorageKey ? readEditorStorage(draftStorageKey) : null;
            const previewRead =
              !tabRead?.value && recoveredAnonymousDraft.current
                ? readEditorStorage(anonymousDraftKey)
                : null;
            const tab = parseStoredDraft(
              (tabRead?.ok ? tabRead.value : null) ?? (previewRead?.ok ? previewRead.value : null),
              draftScope,
              initial?.id,
            );
            if (tab && canonicalDraft(tab) !== canonicalDraft(result.document))
              setRestoreAlternatives({ tab, account: result.document });
            setPendingRestore(result.document);
            setRestoreConflict(!sameSnapshot(result.document.base, initialSnapshot));
          } else {
            setUnreadableDraft(true);
            setDraftReady(false);
            setDraftStorageError("draft_unreadable");
          }
        }
        setCompletedRead(read);
      })
      .catch((cause) => {
        if (active) {
          remoteBlocked.current = true;
          setDraftStorageError(cause, "draft_load_failed");
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    authenticated,
    draftOwner,
    draftStorageKey,
    anonymousDraftKey,
    remotePath,
    initialSnapshot,
    setDraftStorageError,
    read,
    draftScope,
    initial?.id,
    assertAccount,
    preservePendingCreationRef,
  ]);

  // Read the committed editor, before the reveal’s automatic voice selection.
  // Changes while editing must never restart storage recovery.
  const recoverLocal = useEffectEvent(() => {
    if (!draftStorageKey) return;
    if (preservePendingCreationRef.current) {
      const hasLiveContent =
        !sameSnapshot(currentSnapshot, initialSnapshot) || Boolean(conversation?.messages.length);
      const preview = publicPreview ? readEditorStorage(anonymousDraftKey).value : null;
      const storedAnonymous = parseStoredDraft(preview, draftScope, initial?.id);
      if (!hasLiveContent && storedAnonymous) {
        const { merged } = mergeAgentDraft(
          storedAnonymous.base,
          storedAnonymous.current,
          initialSnapshot,
        );
        setGuided(storedAnonymous.guided ?? initialGuided);
        if (storedAnonymous.conversation) {
          setConversation(storedAnonymous.conversation);
          setConversationKey((value) => value + 1);
        }
        setCandidateImage(storedAnonymous.candidateImage ?? null);
        restore(merged);
        setCreationRequestId(storedAnonymous.creationRequestId);
      }
      recoveredAnonymousDraft.current =
        draftOwner !== "anonymous" &&
        storedAnonymous &&
        (!hasLiveContent || storedAnonymous.creationRequestId === creationRequestId)
          ? preview
          : null;
      setPendingRestore(null);
      setRestoreConflict(false);
      setRestoreAlternatives(null);
      setDraftReady(true);
      return;
    }
    const storedRead = readEditorStorage(draftStorageKey);
    if (!storedRead.ok) {
      setDraftStorageError("draft_local_unavailable");
      setDraftReady(true);
      return;
    }
    const anonymousRead =
      publicPreview && draftOwner !== "anonymous" && !storedRead.value
        ? readEditorStorage(anonymousDraftKey)
        : null;
    const stored = parseStoredDraft(
      storedRead.value ?? (anonymousRead?.ok ? anonymousRead.value : null),
      draftScope,
      initial?.id,
    );
    recoveredAnonymousDraft.current = stored && anonymousRead?.ok ? anonymousRead.value : null;
    if (!stored) {
      if (storedRead.value) {
        setUnreadableDraft(true);
        setDraftStorageError("draft_unreadable");
        return;
      }
      setDraftReady(true);
      return;
    }
    // Signing in from the navigation can also promote the current, already open preview.
    if (recoveredAnonymousDraft.current && stored.creationRequestId === creationRequestId) {
      setDraftReady(true);
      return;
    }
    setPendingRestore(stored);
    setRestoreConflict(!sameSnapshot(stored.base, initialSnapshot));
  });
  useEffect(() => {
    recoverLocal();
  }, [draftStorageKey, initialSnapshot, draftScope, initial?.id, publicPreview]);

  function chooseDraft(draft: StoredEditorDraft) {
    setPendingRestore(draft);
    setRestoreConflict(!sameSnapshot(draft.base, initialSnapshot));
    setRestoreAlternatives(null);
  }

  function applyDraft() {
    if (!pendingRestore || !remoteReady || restoreAlternatives) return;
    const restoredGuided = pendingRestore.guided ?? initialGuided;
    if (incomingIdeaPrompt) {
      deferredDraftGuidedRef.current = restoredGuided;
      setGuided(true);
    } else {
      deferredDraftGuidedRef.current = null;
      setGuided(restoredGuided);
    }
    const restoredConversation = pendingRestore.conversation;
    setConversation(
      conversation?.input
        ? { ...(restoredConversation ?? conversation), input: conversation.input }
        : restoredConversation,
    );
    setConversationKey((value) => value + 1);
    if (pendingRestore.referenceRequest) resumeReference(pendingRestore.referenceRequest);
    const { merged, conflicts } = mergeAgentDraft(
      pendingRestore.base,
      pendingRestore.current,
      initialSnapshot,
    );
    captureProductEvent("agent_editor_draft_restored", {
      conflicts: conflicts.length,
    });
    setDraftConflicts(conflicts);
    setCandidateImage(pendingRestore.candidateImage ?? null);
    restore(merged);
    setCreationRequestId(pendingRestore.creationRequestId);
    setBaseContentRevisionId(
      initial?.latestContentRevisionId ?? initial?.contentRevisionId ?? null,
    );
    setGenerationDeadline(null);
    setUnfinishedReplacement(
      Boolean(pendingRestore.unfinishedReplacement || pendingRestore.uploadPending),
    );
    if (
      pendingRestore.generationDeadline &&
      !pendingRestore.referenceRequest &&
      !pendingRestore.candidateImage
    )
      setGenerationNotice("assistant_timeout");
    submission.current = pendingRestore.submission;
    setPendingRestore(null);
    setDraftReady(true);
  }

  const applyRecoveredDraft = useEffectEvent(applyDraft);
  useEffect(() => {
    if (
      pendingRestore &&
      remoteReady &&
      !restoreAlternatives &&
      !restoreConflict &&
      !dirty &&
      !conversation?.input &&
      !conversation?.messages.length
    )
      applyRecoveredDraft();
  }, [pendingRestore, remoteReady, restoreAlternatives, restoreConflict, dirty, conversation]);

  function resetRecovery() {
    setPendingRestore(null);
    setRestoreAlternatives(null);
    setUnreadableDraft(false);
    setDraftConflicts([]);
    setDraftStorageError(null);
    setDraftReady(true);
  }
  function retryRead() {
    setDraftStorageError(null);
    setDraftReadVersion((value) => value + 1);
  }
  function resolveConflict(field: DraftConflict) {
    setDraftConflicts((fields) => fields.filter((value) => value !== field));
  }
  return {
    pendingRestore,
    restoreConflict,
    restoreAlternatives,
    unreadableDraft,
    draftConflicts,
    draftReady,
    setDraftReady,
    draftStorageError,
    setDraftStorageError,
    applyDraft,
    chooseDraft,
    resetRecovery,
    retryRead,
    resolveConflict,
    retireAnonymousDraft,
    creationRequestId,
    setCreationRequestId,
    baseContentRevisionId,
    submission,
    remoteReady,
    draftRecovering,
    remoteVersion,
    remotePath,
    remoteBlocked,
  };
}
