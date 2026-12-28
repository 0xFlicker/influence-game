import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, ApiError } from "@/lib/api";
import {
  AGENT_EDITOR_DRAFT_VERSION,
  removeEditorStorage,
  writeEditorStorage,
} from "../agent-editor-storage";
import type { EditorWorkspace } from "./use-editor-workspace";
import { editorTiming, type StoredEditorDraft } from "./draft-model";
import { sameSnapshot, type EditorSnapshot } from "./profile-model";
import type { DraftRecovery } from "./use-draft-recovery";

/** Serialize writes so each PUT uses its predecessor's acknowledged version. */
export function useDraftWrites(
  {
    profile: { initialSnapshot, currentSnapshot, latestSnapshotRef, dirty },
    session: { authenticated, draftStorageKey, conversation, assertAccount, canWriteDraft },
    mode: { guided, initialGuided },
    jobs: {
      generationDeadline,
      unfinishedReplacement,
      uploading,
      referenceBusy,
      referenceRequest,
      candidateImage,
      discarding,
      submitting,
      discardInFlight,
    },
  }: EditorWorkspace,
  {
    submission,
    remoteReady,
    remoteVersion,
    remotePath,
    remoteBlocked,
    draftReady,
    pendingRestore,
    setDraftStorageError,
    creationRequestId,
    baseContentRevisionId,
    unreadableDraft,
    retireAnonymousDraft,
  }: DraftRecovery,
) {
  const [draftPersisted, setDraftPersisted] = useState(false);
  const writeLocalDraft = useCallback(
    (key: string, draft: StoredEditorDraft) =>
      writeEditorStorage(key, JSON.stringify(draft)) && retireAnonymousDraft(),
    [retireAnonymousDraft],
  );
  const remoteWrites = useRef<Promise<void>>(Promise.resolve());
  const persistRemote = useCallback(
    (document: StoredEditorDraft): Promise<void> => {
      if (!authenticated) return Promise.resolve();
      if (!remoteReady)
        return Promise.reject(new ApiError(503, "Draft recovery unavailable", "draft_load_failed"));
      const next = remoteWrites.current.then(async () => {
        if (discardInFlight.current) return;
        assertAccount();
        const result = await apiFetch<{ version: string }>(remotePath, {
          method: "PUT",
          body: JSON.stringify({ version: remoteVersion.current, document }),
        });
        assertAccount();
        remoteVersion.current = result.version;
        remoteBlocked.current = false;
      });
      remoteWrites.current = next.catch((cause) => {
        remoteBlocked.current = true;
        setDraftStorageError(cause);
      });
      return next;
    },
    [
      authenticated,
      remoteReady,
      remotePath,
      setDraftStorageError,
      assertAccount,
      discardInFlight,
      remoteVersion,
      remoteBlocked,
    ],
  );

  async function deleteRemoteDraft() {
    await remoteWrites.current;
    assertAccount();
    if (authenticated)
      await apiFetch(remotePath, {
        method: "DELETE",
        body: JSON.stringify({ version: remoteVersion.current }),
      });
    remoteVersion.current = null;
  }

  const makeDraft = useCallback(
    (
      current: EditorSnapshot,
      uploadPending: boolean,
      selectedCandidate: boolean,
    ): StoredEditorDraft => ({
      version: AGENT_EDITOR_DRAFT_VERSION,
      savedAt: new Date().toISOString(),
      base: initialSnapshot,
      current,
      creationRequestId,
      baseContentRevisionId,
      generationDeadline,
      uploadPending,
      unfinishedReplacement,
      submission: submission.current,
      referenceRequest: referenceRequest.current,
      candidateImage: selectedCandidate ? null : candidateImage,
      guided,
      conversation,
    }),
    [
      initialSnapshot,
      creationRequestId,
      baseContentRevisionId,
      generationDeadline,
      unfinishedReplacement,
      submission,
      referenceRequest,
      candidateImage,
      guided,
      conversation,
    ],
  );

  const hasRecoverableWork = useCallback(
    (changed: boolean, uploadPending: boolean) =>
      Boolean(
        changed ||
        generationDeadline ||
        unfinishedReplacement ||
        uploadPending ||
        referenceBusy ||
        referenceRequest.current ||
        candidateImage ||
        conversation?.messages.length ||
        guided !== initialGuided,
      ),
    [
      generationDeadline,
      unfinishedReplacement,
      referenceBusy,
      referenceRequest,
      candidateImage,
      conversation,
      guided,
      initialGuided,
    ],
  );

  // Ignore a late confirmation when a newer edit has already superseded this save.
  useEffect(() => {
    let active = true;
    if (
      !draftStorageKey ||
      !canWriteDraft() ||
      discarding ||
      submitting ||
      unreadableDraft ||
      !draftReady ||
      pendingRestore ||
      !remoteReady
    )
      return;
    setDraftPersisted(false);
    if (!hasRecoverableWork(dirty, uploading)) {
      if (!removeEditorStorage(draftStorageKey)) setDraftStorageError("draft_local_unavailable");
      return;
    }
    const timeout = window.setTimeout(() => {
      if (discardInFlight.current || !canWriteDraft()) return;
      const stored = makeDraft(currentSnapshot, uploading, false);
      if (!writeLocalDraft(draftStorageKey, stored)) {
        setDraftStorageError("draft_failed");
        return;
      }
      void persistRemote(stored)
        .then(() => {
          if (active) {
            setDraftPersisted(true);
            setDraftStorageError(null);
          }
        })
        .catch(() => {
          // persistRemote has already surfaced the underlying error.
          if (active) setDraftPersisted(false);
        });
    }, editorTiming.autosaveMs);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [
    draftStorageKey,
    canWriteDraft,
    writeLocalDraft,
    discarding,
    submitting,
    unreadableDraft,
    draftReady,
    pendingRestore,
    remoteReady,
    hasRecoverableWork,
    dirty,
    uploading,
    discardInFlight,
    makeDraft,
    currentSnapshot,
    persistRemote,
    setDraftStorageError,
  ]);

  async function saveLocalDraft(
    current: EditorSnapshot = latestSnapshotRef.current,
    { uploadPending = uploading, selectedCandidate = false } = {},
  ) {
    if (!canWriteDraft()) return false;
    if (unreadableDraft) {
      setDraftStorageError("draft_unreadable");
      return false;
    }
    const hasSnapshotChanges = !sameSnapshot(current, initialSnapshot);
    if (!hasRecoverableWork(hasSnapshotChanges, uploadPending)) return true;
    if (!draftStorageKey) {
      setDraftStorageError("sign_in");
      return false;
    }
    const stored = makeDraft(current, uploadPending, selectedCandidate);
    const localSaved = writeLocalDraft(draftStorageKey, stored);
    setDraftPersisted(false);
    try {
      await persistRemote(stored);
      setDraftPersisted(true);
      setDraftStorageError(localSaved ? null : "draft_local_unavailable");
      return true;
    } catch (cause) {
      setDraftStorageError(cause);
      return false;
    }
  }
  return { draftPersisted, saveLocalDraft, persistRemote, deleteRemoteDraft };
}
