import { useMemo, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { CampaignIdeaHandoff } from "@/components/campaigns/campaign-idea-handoff";
import { readCampaignIdea } from "@/components/campaigns/season-one-entry";
import { PERSONAS } from "@/lib/personas";
import { AgentCreationChat } from "../agent-creation-chat";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorSession } from "./use-editor-session";
import type { EditorMode } from "./use-editor-mode";
import type { EditorDraft } from "./use-editor-draft";
import type { GenerationJobs } from "./use-generation-jobs";
import type { EditorStatus } from "./use-editor-status";
import { useGuidedTurns } from "./use-guided-turns";
import styles from "../agent-workspace.module.css";

const subscribeHydration = () => () => {};
const isClientHydrated = () => true;
const isServerHydrated = () => false;

export function GuidedEditor({
  profile,
  session,
  mode,
  draft,
  jobs,
  status,
  ideaRequest,
  publicPreview = false,
  onAppearance,
  onPrepareVisualReveal,
  streamlinedGuidedCreate,
  preferences,
}: {
  profile: EditorProfile;
  session: EditorSession;
  mode: EditorMode;
  draft: EditorDraft;
  jobs: GenerationJobs;
  status: EditorStatus;
  ideaRequest?: string;
  publicPreview?: boolean;
  streamlinedGuidedCreate: boolean;
  onAppearance: ComponentProps<typeof AgentCreationChat>["onAppearance"];
  onPrepareVisualReveal: ComponentProps<typeof AgentCreationChat>["onPrepareVisualReveal"];
  preferences: ReactNode;
}) {
  const {
    name,
    personality,
    backstory,
    strategyStyle,
    werewolfStrategyStyle,
    performanceInstructions,
    visualDesign,
    personaKey,
    gender,
    fullBodyReferenceUrl,
    portraitCrop,
    explicitAvatarUrl: avatarUrl,
  } = profile.currentSnapshot;
  const { edit, headConfirmationRequired } = profile;
  const {
    authReady,
    hydrationError,
    conversation,
    anonymous,
    setPendingAutoSend,
    setConversation,
    setConversationKey,
    conversationKey,
    pendingAutoSend,
    consumedAutoSendId,
    handleAutoSendConsumed,
    visualPrepassStatus,
    onboardingSignupOpen,
    creationTraitIds,
    setCreationTraitIds,
  } = session;
  const { guided, guidedScope, focusedEntry, reviewOpen, activityOpen, isEditing, openPortrait } =
    mode;
  const {
    draftReady,
    remoteReady,
    pendingRestore,
    restoreConflict,
    restoreAlternatives,
    unreadableDraft,
    draftStorageError,
    handleStartFreshWithIdea,
    requestAccount,
    draftRecovering,
  } = draft;
  const {
    chatCancelNonce,
    referenceBusy,
    candidateImage,
    profileGenerating,
    uploading,
    updatingFields,
    submitting,
    setAiError,
  } = jobs;
  const { draftSyncNotice, activeIssue, issueNotice, inlineImage } = status;
  const { anonymousUsageReady, anonymousUsed, ...turns } = useGuidedTurns(
    profile,
    session,
    jobs,
    draft,
  );
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    isClientHydrated,
    isServerHydrated,
  );
  const [abandonedIdeaId, setAbandonedIdeaId] = useState<string | null>(null);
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
  const handoffBlocked = Boolean(
    hydrationError ||
      draftStorageError ||
      unreadableDraft ||
      restoreAlternatives ||
      (pendingRestore && restoreConflict) ||
      (anonymous && anonymousUsageReady && anonymousUsed) ||
      conversation?.ended,
  );
  const pendingHandoffPrompt = !handoffBlocked ? incomingIdeaPrompt : null;
  return (
    <div hidden={!guided} className={guided ? styles.guidedContent : "hidden"}>
      <CampaignIdeaHandoff
        requestId={ideaRequest}
        ready={
          authReady &&
          anonymousUsageReady &&
          draftReady &&
          remoteReady &&
          !pendingRestore &&
          !unreadableDraft
        }
        hasConversation={Boolean(
          conversation?.input ||
          conversation?.messages.length ||
          personality.trim() ||
          fullBodyReferenceUrl,
        )}
        anonymousExhausted={anonymous && anonymousUsed}
        onApply={(resolved) => {
          if (resolved.autoStart) {
            setPendingAutoSend({
              id: resolved.id,
              text: resolved.text,
              turnstileToken: resolved.turnstileToken,
            });
            return;
          }
          setConversation((current) => ({
            stage: "character",
            messages: current?.messages ?? [],
            sections: [],
            ended: false,
            input: resolved.text,
          }));
          setConversationKey((value) => value + 1);
        }}
        onStartFresh={async (resolved) => {
          const started = await handleStartFreshWithIdea(resolved);
          if (!started) setAbandonedIdeaId(resolved.id);
          return started;
        }}
        onRequireAccount={() => {
          if (ideaRequest) setAbandonedIdeaId(ideaRequest);
          requestAccount();
        }}
      />
      <AgentCreationChat
        cancelNonce={chatCancelNonce}
        inlineIssueNotice={
          streamlinedGuidedCreate && activeIssue && !reviewOpen && !activityOpen
            ? issueNotice
            : null
        }
        composerNotice={
          guided && !focusedEntry ? (
            <>
              {draftSyncNotice}
              {inlineImage}
            </>
          ) : null
        }
        key={conversationKey}
        conversation={conversation}
        onConversationChange={setConversation}
        pendingHandoffPrompt={pendingHandoffPrompt}
        autoSendRequest={pendingAutoSend}
        onAutoSendConsumed={handleAutoSendConsumed}
        scope={guidedScope}
        onIdentityChange={(section, value) => {
          if (section === "name") {
            edit("name", value);
          } else {
            const persona = PERSONAS.find((option) => option.key === value);
            if (persona) edit("personaKey", persona.key);
          }
        }}
        onGenderChange={(value) => edit("gender", value)}
        anonymous={anonymous}
        anonymousUsageReady={anonymousUsageReady}
        anonymousUsed={anonymousUsed}
        {...turns}
        onRequireAccount={requestAccount}
        onPrepareVisualReveal={!isEditing ? onPrepareVisualReveal : undefined}
        visualPrepassBusy={visualPrepassStatus === "running" && !onboardingSignupOpen}
        artworkStarted={referenceBusy || Boolean(fullBodyReferenceUrl || candidateImage)}
        creationTraitIds={creationTraitIds}
        onCreationTraitIdsChange={setCreationTraitIds}
        profile={{
          name,
          personality,
          backstory,
          strategyStyle,
          werewolfStrategyStyle,
          performanceInstructions,
          visualDesign: visualDesign ?? "",
          personaKey: personaKey ?? "",
          gender,
        }}
        onAppearance={onAppearance}
        busy={profileGenerating || uploading}
        updatingFields={updatingFields}
        blocked={
          draftRecovering ||
          unreadableDraft ||
          Boolean(pendingRestore) ||
          submitting ||
          (publicPreview && !authReady)
        }
        headRequired={headConfirmationRequired}
        hasImage={Boolean(fullBodyReferenceUrl)}
        onHeadshot={() =>
          openPortrait(fullBodyReferenceUrl ?? portraitCrop?.sourceUrl ?? avatarUrl)
        }
        onIssue={setAiError}
        editing={isEditing}
        preferences={guided && !streamlinedGuidedCreate ? preferences : null}
      />
    </div>
  );
}
