import type { ComponentProps, ReactNode } from "react";
import { CampaignIdeaHandoff } from "@/components/campaigns/campaign-idea-handoff";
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

export function GuidedEditor({
  profile,
  session,
  mode,
  draft,
  jobs,
  status,
  ideaRequest,
  pendingHandoffPrompt: basePendingHandoffPrompt = null,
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
  pendingHandoffPrompt?: string | null;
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
    conversation,
    anonymous,
    setPendingAutoSend,
    setAbandonedIdeaId,
    setConversation,
    setConversationKey,
    conversationKey,
    pendingAutoSend,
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
    unreadableDraft,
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
  const pendingHandoffPrompt =
    anonymous && anonymousUsageReady && anonymousUsed ? null : basePendingHandoffPrompt;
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
        onStartFresh={handleStartFreshWithIdea}
        onRequireAccount={() => {
          if (ideaRequest) setAbandonedIdeaId(ideaRequest);
          requestAccount();
        }}
      />
      <AgentCreationChat
        cancelNonce={chatCancelNonce}
        inlineIssueNotice={
          !pendingHandoffPrompt &&
          streamlinedGuidedCreate &&
          activeIssue &&
          !reviewOpen &&
          !activityOpen
            ? issueNotice
            : null
        }
        composerNotice={
          guided && !focusedEntry ? (
            <>
              {draftSyncNotice}
              {!pendingHandoffPrompt && inlineImage}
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
