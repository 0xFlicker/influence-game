"use client";

import type { AgentFormProps } from "./agent-editor/profile-model";
import { AgentIssueNotice, agentIssue } from "./agent-issue";
import { useEditorAccount, type EditorAccount } from "./agent-editor/use-editor-session";
import { useEditorWorkspace } from "./agent-editor/use-editor-workspace";
import { useEditorDraft } from "./agent-editor/use-editor-draft";
import { useArtwork } from "./agent-editor/use-artwork";
import { useVisualReveal } from "./agent-editor/use-visual-reveal";
import { useProfileAuthoring } from "./agent-editor/use-profile-authoring";
import { useSubmission } from "./agent-editor/use-submission";
import { useEditorStatus } from "./agent-editor/use-editor-status";
import { EditorOnboarding } from "./agent-editor/editor-onboarding";
import { EditorHeader, EditorFooter, EditorPreferences } from "./agent-editor/editor-controls";
import { DraftRecoveryPanel } from "./agent-editor/draft-recovery-panel";
import { EditorArtStage, PortraitDialog } from "./agent-editor/editor-artwork";
import { GuidedEditor } from "./agent-editor/guided-editor";
import { AdvancedEditor } from "./agent-editor/advanced-editor";
import { ReviewDialog, DiscardDialog } from "./agent-editor/editor-dialogs";
import styles from "./agent-workspace.module.css";

export type { EditorSnapshot, StrategyComparison } from "./agent-editor/profile-model";
export { mergeAgentDraft } from "./agent-editor/draft-model";

/** Shared editor for public creation, signed-in edits, strategy reviews and entry artwork. */
export function AgentForm(props: AgentFormProps) {
  const account = useEditorAccount(props);
  if (account.switchedAccount) {
    return (
      <AgentIssueNotice
        issue={agentIssue("account_changed", "draft")}
        onAction={() => window.location.reload()}
      />
    );
  }
  return <AgentEditor props={props} account={account} />;
}

function AgentEditor({ props, account }: { props: AgentFormProps; account: EditorAccount }) {
  const workspace = useEditorWorkspace(props, account);
  const { profile, session, mode, jobs } = workspace;
  const draft = useEditorDraft(workspace);
  const artwork = useArtwork(workspace, draft);
  const onPrepareVisualReveal = useVisualReveal(workspace, draft, artwork);
  const authoring = useProfileAuthoring(workspace, draft, artwork);
  const submission = useSubmission(workspace, draft, artwork);
  const status = useEditorStatus(workspace, draft, artwork, submission);

  const { initial, draftScope, submitLabel, entryArtwork, publicPreview } = props;
  const {
    authenticated,
    anonymous,
    pendingRevealAfterAuth,
    onboardingSignupOpen,
    revealStageOpen,
  } = session;
  const { guided, isEditing, focusedEntry } = mode;
  const { fullBodyReferenceUrl, explicitAvatarUrl: avatarUrl } = profile.currentSnapshot;
  const { imageGenerationBlocked, candidateImage, referenceBusy, submitting, discarding } = jobs;
  const { draftSyncNotice, inlineImage } = status;
  const awaitingPostAuthReveal =
    authenticated &&
    !isEditing &&
    !imageGenerationBlocked &&
    (pendingRevealAfterAuth || onboardingSignupOpen);
  const effectiveRevealStageOpen = revealStageOpen || awaitingPostAuthReveal;
  const workspaceHidden = (onboardingSignupOpen && anonymous) || effectiveRevealStageOpen;
  const basePendingHandoffPrompt =
    session.incomingIdeaPrompt &&
    !session.hydrationError &&
    !draft.draftStorageError &&
    !draft.unreadableDraft &&
    !draft.restoreAlternatives &&
    !(draft.pendingRestore && draft.restoreConflict)
      ? session.incomingIdeaPrompt
      : null;
  const suppressingReplacedDraft = Boolean(basePendingHandoffPrompt);
  const effectiveHasArt =
    !suppressingReplacedDraft &&
    Boolean(fullBodyReferenceUrl || avatarUrl || candidateImage || referenceBusy);
  const streamlinedGuidedCreate =
    guided &&
    !isEditing &&
    !focusedEntry &&
    (suppressingReplacedDraft || (!fullBodyReferenceUrl && !candidateImage));
  const controls = { profile, mode, draft, jobs, status, streamlinedGuidedCreate };
  const preferences = !anonymous ? (
    <EditorPreferences profile={profile} disabled={submitting || draft.draftRecovering} />
  ) : null;

  return (
    <>
      <EditorOnboarding
        session={session}
        profile={profile}
        mode={mode}
        jobs={jobs}
        artwork={artwork}
        submission={submission}
        revealOpen={effectiveRevealStageOpen}
      />
      <form
        hidden={workspaceHidden}
        style={workspaceHidden ? { display: "none" } : undefined}
        data-agent-workspace
        onSubmit={submission.handleSubmit}
        className={styles.workspace}
        data-editing={isEditing}
        data-entry-artwork={focusedEntry || undefined}
        data-entry-preview={
          focusedEntry
            ? Boolean(fullBodyReferenceUrl || candidateImage || referenceBusy)
            : undefined
        }
        data-mode={guided ? "guided" : "advanced"}
        data-streamlined-create={streamlinedGuidedCreate || undefined}
        data-has-art={effectiveHasArt}
      >
        <fieldset disabled={submitting || discarding} className="contents">
          <legend className="sr-only">Agent draft</legend>
          <EditorHeader
            {...controls}
            entryArtwork={entryArtwork}
            publicPreview={publicPreview}
            session={session}
            suppressReplacedDraft={suppressingReplacedDraft}
          />
          {(!guided || focusedEntry) && draftSyncNotice}
          <DraftRecoveryPanel profile={profile} draft={draft} />
          {focusedEntry && inlineImage}
          <div className={styles.layout}>
            {!suppressingReplacedDraft && (
              <EditorArtStage
                initial={initial}
                entryArtwork={entryArtwork}
                submitLabel={submitLabel}
                profile={profile}
                mode={mode}
                jobs={jobs}
                draft={draft}
                artwork={artwork}
                submission={submission}
                status={status}
              />
            )}
            <div className={styles.content} hidden={focusedEntry}>
              <GuidedEditor
                {...controls}
                ideaRequest={props.ideaRequest}
                pendingHandoffPrompt={basePendingHandoffPrompt}
                publicPreview={publicPreview}
                session={session}
                onAppearance={authoring.onAppearance}
                onPrepareVisualReveal={onPrepareVisualReveal}
                preferences={preferences}
              />
              <AdvancedEditor
                profile={profile}
                mode={mode}
                jobs={jobs}
                strategyComparison={props.strategyComparison}
                showLiveChanges={props.showLiveChanges}
                artworkBlocked={submission.artworkBlocked}
                draftRecovering={draft.draftRecovering}
                completeMissingDetails={authoring.completeMissingDetails}
                generateReference={artwork.generateReference}
              />
            </div>
          </div>
          {!guided && !focusedEntry && preferences}
          {!guided && !focusedEntry && inlineImage}
          <PortraitDialog profile={profile} mode={mode} jobs={jobs} submission={submission} />
          <EditorFooter
            {...controls}
            initial={initial}
            draftScope={draftScope}
            artwork={artwork}
            reviewDisabled={submission.reviewDisabled}
          />
          {mode.reviewOpen && (
            <ReviewDialog
              initial={initial}
              submitLabel={submitLabel}
              profile={profile}
              submission={submission}
              referenceBusy={referenceBusy}
              submitting={submitting}
              issueNotice={status.issueNotice}
              onClose={() => mode.setReviewOpen(false)}
            />
          )}
          {mode.confirmDiscard && (
            <DiscardDialog
              isEditing={isEditing}
              confirmCancel={draft.confirmCancel}
              onClose={() => mode.setConfirmDiscard(false)}
            />
          )}
        </fieldset>
      </form>
    </>
  );
}
