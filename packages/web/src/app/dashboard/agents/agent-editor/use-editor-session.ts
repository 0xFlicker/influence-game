import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import { useAuth } from "@/hooks/use-auth";
import { captureSession } from "@/hooks/use-session-ready";
import { expectedUserIdForToken, getAuthToken } from "@/lib/api/session";
import { ApiError } from "@/lib/api";
import { clearCampaignIdea, readCampaignIdea } from "@/components/campaigns/season-one-entry";
import type { VisualPrepassStatus } from "@/components/onboarding-signup-gate";
import type { CharacterConversation } from "../agent-creation-chat";
import {
  agentEditorDraftKey,
  clearPendingPostAuthAction,
  writePendingPostAuthAction,
  readPendingPostAuthAction,
  type PendingPostAuthAction,
} from "../agent-editor-storage";
import { createRequestId } from "./draft-model";
import type { AgentFormProps } from "./profile-model";

export type EditorSession = ReturnType<typeof useEditorSession>;
export type EditorAccount = ReturnType<typeof useEditorAccount>;

const subscribeHydration = () => () => {};
const isClientHydrated = () => true;
const isServerHydrated = () => false;

/** A public creation may acquire its first account. It must never move to a second account. */
export function useEditorAccount({ publicPreview = false }: AgentFormProps) {
  const { account, tokenClaims, ready: authReady, authenticated, hydrationError, openCreateAccount } = useAuth();
  const anonymous = publicPreview && !authenticated;
  const [firstAccount, setFirstAccount] = useState(account?.id ?? null);
  if (!firstAccount && account?.id) setFirstAccount(account.id);
  // A refresh can temporarily clear the account while keeping the same bearer subject.
  const currentOwner =
    account?.id ??
    (authenticated ? tokenClaims?.userId : null) ??
    (firstAccount && !authReady ? expectedUserIdForToken(getAuthToken()) : null);
  const switchedAccount = Boolean(firstAccount && currentOwner !== firstAccount);
  // A signed-in session with hydration still pending has no writable draft key.
  const draftOwner = firstAccount ?? (authReady && publicPreview && !authenticated ? "anonymous" : null);
  const activeOwner = useRef(draftOwner);
  const isCurrent = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    activeOwner.current = draftOwner;
    // Shared credentials change before the browser delivers the cross-tab notification.
    // Check the live bearer again at dispatch, including for an already queued write.
    const session = firstAccount ? captureSession() : null;
    isCurrent.current = () => {
      if (switchedAccount) return false;
      if (!session) return true;
      return (!session.ownerId || session.ownerId === firstAccount) && session.isCurrent();
    };
  }, [draftOwner, firstAccount, switchedAccount]);
  const accountChanged = useCallback(() => !isCurrent.current(), []);
  // An in-flight public prepass can finish after sign-in. Its callback still holds the public key.
  const canWriteDraft = useCallback(
    () => activeOwner.current === draftOwner && isCurrent.current(),
    [draftOwner],
  );
  const assertAccount = useCallback(() => {
    if (accountChanged()) throw new ApiError(409, "Your account changed.", "account_changed");
  }, [accountChanged]);
  return {
    accountId: account?.id,
    authReady,
    authenticated,
    hydrationError,
    anonymous,
    openCreateAccount,
    switchedAccount,
    accountChanged,
    canWriteDraft,
    assertAccount,
    draftOwner,
  };
}

export function useEditorSession(
  { publicPreview = false, initial, draftScope, ideaRequest }: AgentFormProps,
  account: EditorAccount,
) {
  const { draftOwner, authenticated } = account;
  const anonymousDraftKey = agentEditorDraftKey("anonymous", draftScope);
  const draftStorageKey = draftOwner ? agentEditorDraftKey(draftOwner, draftScope) : null;
  const [initialPendingPostAuth] = useState(() =>
    !initial && publicPreview && typeof window !== "undefined"
      ? readPendingPostAuthAction(draftScope)
      : null,
  );
  const [onboardingSignupOpen, setOnboardingSignupOpen] = useState(false);
  const [revealStageOpen, setRevealStageOpen] = useState(
    () => authenticated && !initial && initialPendingPostAuth?.kind === "visual_reveal",
  );
  const [visualPrepassStatus, setVisualPrepassStatus] = useState<VisualPrepassStatus>(
    initialPendingPostAuth?.kind === "visual_reveal" && initialPendingPostAuth.visualDesign
      ? "ready"
      : "idle",
  );
  const [visualPrepassError, setVisualPrepassError] = useState<string | null>(null);
  const pendingVisualPrepassRef = useRef<Promise<string | null> | null>(
    initialPendingPostAuth?.kind === "visual_reveal" && initialPendingPostAuth.visualDesign
      ? Promise.resolve(initialPendingPostAuth.visualDesign)
      : null,
  );
  const pendingVisualInputsRef = useRef<{
    creationTraitIds: AgentCreationTraitId[];
    visualNote: string;
  } | null>(
    initialPendingPostAuth?.kind === "visual_reveal" && !initialPendingPostAuth.visualDesign
      ? {
          creationTraitIds: initialPendingPostAuth.creationTraitIds as AgentCreationTraitId[],
          visualNote: initialPendingPostAuth.visualNote,
        }
      : null,
  );
  const preservePendingCreationRef = useRef(Boolean(initialPendingPostAuth));
  const [pendingRevealAfterAuth, setPendingRevealAfterAuth] = useState(
    initialPendingPostAuth?.kind === "visual_reveal",
  );
  const pendingChatSendAfterAuthRef = useRef<Extract<
    PendingPostAuthAction,
    { kind: "chat_send" }
  > | null>(initialPendingPostAuth?.kind === "chat_send" ? initialPendingPostAuth : null);
  const [conversation, setConversation] = useState<CharacterConversation>();
  const [conversationKey, setConversationKey] = useState(0);
  const [pendingAutoSend, setPendingAutoSend] = useState<{
    id: string;
    text: string;
    turnstileToken?: string;
  } | null>(null);
  const [consumedAutoSendId, setConsumedAutoSendId] = useState<string | null>(null);
  const [abandonedIdeaId, setAbandonedIdeaId] = useState<string | null>(null);
  const deferredDraftGuidedRef = useRef<boolean | null>(null);
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    isClientHydrated,
    isServerHydrated,
  );
  const incomingIdeaPrompt = useMemo(() => {
    if (
      !hydrated ||
      !ideaRequest ||
      consumedAutoSendId === ideaRequest ||
      abandonedIdeaId === ideaRequest
    ) {
      return null;
    }
    try {
      const payload = readCampaignIdea(ideaRequest);
      return payload?.autoStart && payload.text.trim() ? payload.text.trim() : null;
    } catch {
      return null;
    }
  }, [hydrated, ideaRequest, consumedAutoSendId, abandonedIdeaId]);
  const [creationTraitIds, setCreationTraitIds] = useState<AgentCreationTraitId[]>([]);

  function rememberVisualReveal(
    input: { creationTraitIds: AgentCreationTraitId[]; visualNote: string },
    design: string | null,
    prepass?: Promise<string | null>,
  ) {
    const id = createRequestId();
    pendingVisualPrepassRef.current = prepass ?? (design ? Promise.resolve(design) : null);
    pendingVisualInputsRef.current = design
      ? null
      : { ...input, creationTraitIds: [...input.creationTraitIds] };
    pendingChatSendAfterAuthRef.current = null;
    setPendingRevealAfterAuth(true);
    preservePendingCreationRef.current = true;
    writePendingPostAuthAction(draftScope, {
      id,
      kind: "visual_reveal",
      savedAt: Date.now(),
      visualDesign: design,
      creationTraitIds: design ? [] : [...input.creationTraitIds],
      visualNote: input.visualNote,
    });
    return id;
  }

  function clearContinuation() {
    clearPendingPostAuthAction(draftScope);
    setPendingRevealAfterAuth(false);
    pendingChatSendAfterAuthRef.current = null;
    preservePendingCreationRef.current = false;
  }

  function resumeAppearance(input?: string) {
    setConversation((current) => ({
      ...(current ?? { messages: [], sections: [], ended: false }),
      stage: "appearance",
      input: input ?? current?.input ?? "",
    }));
    setConversationKey((value) => value + 1);
  }

  function restoreVisualInputs() {
    const savedInputs = pendingVisualInputsRef.current;
    if (!savedInputs) return;
    setCreationTraitIds(savedInputs.creationTraitIds);
    if (savedInputs.visualNote.trim()) resumeAppearance(savedInputs.visualNote);
  }

  const handleAutoSendConsumed = useCallback((id: string) => {
    deferredDraftGuidedRef.current = null;
    setConsumedAutoSendId(id);
    try {
      clearCampaignIdea(id);
    } catch (cause) {
      console.warn("[creator] Could not clear the dispatched campaign idea", cause);
    }
    setPendingAutoSend((current) => (current?.id === id ? null : current));
    if (typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("idea")) {
          url.searchParams.delete("idea");
          window.history.replaceState(
            window.history.state,
            "",
            `${url.pathname}${url.search}${url.hash}`,
          );
        }
      } catch (cause) {
        console.warn("[creator] Could not remove the dispatched idea from navigation", cause);
      }
    }
  }, []);

  return {
    ...account,
    draftStorageKey,
    anonymousDraftKey,
    clearContinuation,
    rememberVisualReveal,
    onboardingSignupOpen,
    setOnboardingSignupOpen,
    revealStageOpen,
    setRevealStageOpen,
    visualPrepassStatus,
    setVisualPrepassStatus,
    visualPrepassError,
    setVisualPrepassError,
    pendingVisualPrepassRef,
    pendingVisualInputsRef,
    preservePendingCreationRef,
    pendingChatSendAfterAuthRef,
    pendingRevealAfterAuth,
    setPendingRevealAfterAuth,
    restoreVisualInputs,
    resumeAppearance,
    conversation,
    setConversation,
    conversationKey,
    setConversationKey,
    creationTraitIds,
    setCreationTraitIds,
    pendingAutoSend,
    setPendingAutoSend,
    consumedAutoSendId,
    abandonedIdeaId,
    setAbandonedIdeaId,
    deferredDraftGuidedRef,
    incomingIdeaPrompt,
    handleAutoSendConsumed,
  };
}
