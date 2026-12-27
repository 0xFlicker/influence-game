import { useCallback, useEffect, useRef, useState } from "react";
import type { CharacterField } from "@influence/engine/agent-creation-assistant";
import { ApiError, type CharacterImageDraft } from "@/lib/api";
import { useAgentGenerations } from "../agent-generations";
import { useAgentIssue } from "../agent-issue";
import { observeCharacterReferenceJob } from "../character-reference-stream";
import {
  readEditorStorage,
  removeEditorStorage,
  writeEditorStorage,
} from "../agent-editor-storage";
import { editorTiming, type ReferenceRequest } from "./draft-model";
import type { EditorSession } from "./use-editor-session";

export type GenerationJobs = ReturnType<typeof useGenerationJobs>;

/**
 * Separate text and reference epochs let the editor keep an image in flight during a
 * text edit. Discard and unmount invalidate both, including any delayed SSE completion.
 */
export function useGenerationJobs({
  draftStorageKey,
  revealStageOpen,
  setRevealStageOpen,
  accountChanged,
}: EditorSession) {
  const referenceEpoch = useRef(0);
  const formMountedRef = useRef(true);
  const [referenceStage, setReferenceStage] = useState("image");
  const [referenceStartedAt, setReferenceStartedAt] = useState<string | null>(null);
  const [candidateImage, setCandidateImage] = useState<CharacterImageDraft | null>(null);
  const [referenceBusy, setReferenceBusy] = useState(false);
  const [referenceChecking, setReferenceChecking] = useState(false);
  const [referenceError, setReferenceError] = useAgentIssue("artwork");
  // Awaiting work needs the request synchronously. Render only its state-backed ID.
  const referenceRequest = useRef<ReferenceRequest | null>(null);
  const [referenceRequestId, setReferenceRequestId] = useState<string>();
  function setReferenceRequest(request: ReferenceRequest | null) {
    referenceRequest.current = request;
    setReferenceRequestId(request?.requestId);
  }
  const [profileGenerating, setProfileGenerating] = useState(false);
  const [generatingFields, setGeneratingFields] = useState<CharacterField[]>([]);
  const updatingFields = profileGenerating ? generatingFields : [];
  function textActivity(field: CharacterField) {
    const active = updatingFields.includes(field);
    return { "data-updating": active || undefined, "aria-busy": active };
  }
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useAgentIssue("save");
  const [aiError, setAiError] = useAgentIssue("assistant");
  const profileRequestChecked = useRef(false);
  const [profileRequestBlocked, setProfileRequestBlocked] = useState(false);
  const discardInFlight = useRef(false);
  const [discarding, setDiscarding] = useState(false);
  const [chatCancelNonce, setChatCancelNonce] = useState(0);
  const generationEpoch = useRef(0);
  const [generationDeadline, setGenerationDeadline] = useState<number | null>(null);
  const [unfinishedReplacement, setUnfinishedReplacement] = useState(false);
  const [generationNotice, setGenerationNotice] = useAgentIssue("assistant");
  const [referencePreviewUrl, setReferencePreviewUrl] = useState<string | null>(null);
  const referenceStreamAbortRef = useRef<AbortController | null>(null);
  const pendingReferencePromiseRef = useRef<Promise<CharacterImageDraft | null> | null>(null);
  const generationBusy = profileGenerating || referenceBusy;
  const generations = useAgentGenerations();
  const imageGenerationBlocked =
    !generations.error && generations.rows.some((row) => row.blocksGeneration);

  useEffect(() => {
    if (
      revealStageOpen &&
      imageGenerationBlocked &&
      !candidateImage &&
      !referenceBusy &&
      !referenceRequest.current
    ) {
      setRevealStageOpen(false);
    }
  }, [revealStageOpen, imageGenerationBlocked, candidateImage, referenceBusy, setRevealStageOpen]);

  const invalidate = useCallback(() => {
    generationEpoch.current += 1;
    referenceEpoch.current += 1;
    referenceStreamAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    formMountedRef.current = true;
    return () => {
      formMountedRef.current = false;
      invalidate();
    };
  }, [invalidate]);

  function stopGeneration() {
    invalidate();
    setProfileGenerating(false);
    setReferenceBusy(false);
    setReferenceChecking(false);
    setGenerationDeadline(null);
  }

  function retireGeneration() {
    stopGeneration();
    setReferenceRequest(null);
    setUnfinishedReplacement(false);
    setAiError(null);
    setReferenceError(null);
    setSaveError(null);
    setGenerationNotice(null);
  }

  function isCurrentTurn(epoch: number) {
    return (
      formMountedRef.current &&
      !discardInFlight.current &&
      epoch === generationEpoch.current &&
      !accountChanged()
    );
  }

  function beginGeneration() {
    const epoch = ++generationEpoch.current;
    setGenerationDeadline(Date.now() + editorTiming.generationMs);
    setGenerationNotice(null);
    return epoch;
  }
  const interruptGeneration = useCallback(
    (message: string) => {
      generationEpoch.current += 1;
      if (draftStorageKey) writeEditorStorage(`${draftStorageKey}:interrupted`, String(Date.now()));
      setGenerationDeadline(null);
      setProfileGenerating(false);
      setReferenceBusy(false);
      setUnfinishedReplacement(true);
      setGenerationNotice(message);
    },
    [draftStorageKey, setGenerationNotice],
  );
  useEffect(() => {
    if (!generationDeadline) return;
    const timer = window.setTimeout(
      () => interruptGeneration("assistant_timeout"),
      Math.max(0, generationDeadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [generationDeadline, interruptGeneration]);
  function hasPendingReferenceRequest() {
    const savedReference = draftStorageKey
      ? readEditorStorage(`${draftStorageKey}:visual-reference`)
      : null;
    return Boolean(
      referenceRequest.current || referenceBusy || (savedReference?.ok && savedReference.value),
    );
  }
  async function observeReference(
    requestId: string,
    epoch: number,
  ): Promise<CharacterImageDraft | null> {
    referenceStreamAbortRef.current?.abort();
    const controller = new AbortController();
    referenceStreamAbortRef.current = controller;
    const deadlineMs = Date.now() + editorTiming.generationMs;
    const observation = (async (): Promise<CharacterImageDraft | null> => {
      try {
        const terminal = await observeCharacterReferenceJob<CharacterImageDraft>({
          requestId,
          deadlineMs,
          signal: controller.signal,
          isCurrent: () => epoch === referenceEpoch.current && !accountChanged(),
          onConnectionChecking: (checking) => {
            if (epoch === referenceEpoch.current) setReferenceChecking(checking);
          },
          onSnapshot: (job) => {
            if (epoch !== referenceEpoch.current) return;
            setReferenceChecking(false);
            setReferenceStage(job.stage);
            setReferenceStartedAt(job.createdAt);
            if (job.result?.fullBodyReferenceUrl) {
              setReferencePreviewUrl(job.result.fullBodyReferenceUrl);
            }
          },
        });
        if (!terminal || epoch !== referenceEpoch.current || accountChanged()) return null;
        if (terminal.status === "ready" && terminal.result) return terminal.result;
        if (terminal.status === "selected" || terminal.status === "discarded") {
          if (referenceRequest.current?.requestId === requestId) {
            clearReferencePointer();
            setUnfinishedReplacement(false);
          }
          generations.refresh();
          return null;
        }
        if (terminal.status === "ready")
          throw new ApiError(409, "Artwork changed", "artwork_changed");
        if (terminal.status === "failed")
          throw new ApiError(
            409,
            terminal.error ?? "Image preparation failed",
            terminal.errorCode ?? undefined,
            terminal.retryable,
          );
        return null;
      } finally {
        if (referenceStreamAbortRef.current === controller) {
          referenceStreamAbortRef.current = null;
        }
        if (epoch === referenceEpoch.current) setReferenceChecking(false);
      }
    })();
    pendingReferencePromiseRef.current = observation;
    try {
      return await observation;
    } finally {
      if (pendingReferencePromiseRef.current === observation) {
        pendingReferencePromiseRef.current = null;
      }
    }
  }

  function clearReferencePointer() {
    if (draftStorageKey) removeEditorStorage(draftStorageKey + ":visual-reference");
    setReferenceRequest(null);
  }

  function acceptReferenceResult(result: CharacterImageDraft) {
    setGenerationDeadline(null);
    setReferencePreviewUrl(null);
    setCandidateImage(result);
    setUnfinishedReplacement(false);
    clearReferencePointer();
    generations.refresh();
  }

  async function checkImageStatus(id: string) {
    const epoch = ++referenceEpoch.current;
    setReferenceBusy(true);
    setReferenceChecking(true);
    setReferenceError(null);
    try {
      const result = await observeReference(id, epoch);
      if (result) acceptReferenceResult(result);
    } catch (error) {
      if (epoch === referenceEpoch.current) setReferenceError(error);
    } finally {
      if (epoch === referenceEpoch.current) setReferenceBusy(false);
    }
  }

  function resumeReference(request: ReferenceRequest) {
    setReferenceRequest(request);
    if (draftStorageKey)
      writeEditorStorage(draftStorageKey + ":visual-reference", JSON.stringify(request));
    if (!request.requestId) return;
    const epoch = ++referenceEpoch.current;
    setReferenceBusy(true);
    void observeReference(request.requestId, epoch)
      .then((result) => {
        if (result && epoch === referenceEpoch.current) acceptReferenceResult(result);
      })
      .catch((cause) => {
        if (epoch === referenceEpoch.current) setReferenceError(cause);
      })
      .finally(() => {
        if (epoch === referenceEpoch.current) setReferenceBusy(false);
      });
  }

  return {
    profileGenerating,
    setProfileGenerating,
    setGeneratingFields,
    updatingFields,
    textActivity,
    generationEpoch,
    generationDeadline,
    setGenerationDeadline,
    generationBusy,
    beginGeneration,
    generationNotice,
    setGenerationNotice,
    aiError,
    setAiError,
    profileRequestChecked,
    profileRequestBlocked,
    setProfileRequestBlocked,
    saveError,
    setSaveError,
    uploading,
    setUploading,
    submitting,
    setSubmitting,
    discardInFlight,
    discarding,
    setDiscarding,
    chatCancelNonce,
    setChatCancelNonce,
    unfinishedReplacement,
    setUnfinishedReplacement,
    formMountedRef,
    isCurrentTurn,
    stopGeneration,
    retireGeneration,
    generations,
    imageGenerationBlocked,
    referenceRequest,
    referenceRequestId,
    setReferenceRequest,
    referenceEpoch,
    referenceError,
    setReferenceError,
    referenceBusy,
    setReferenceBusy,
    referenceChecking,
    setReferenceChecking,
    referencePreviewUrl,
    setReferencePreviewUrl,
    referenceStage,
    setReferenceStage,
    referenceStartedAt,
    setReferenceStartedAt,
    referenceStreamAbortRef,
    pendingReferencePromiseRef,
    candidateImage,
    setCandidateImage,
    hasPendingReferenceRequest,
    observeReference,
    acceptReferenceResult,
    clearReferencePointer,
    checkImageStatus,
    resumeReference,
  };
}
