import { ModelPreferencePicker } from "@/components/model-preference-picker";
import { AgentVoicePicker } from "../voice-audition-picker";
import { AgentOperationActivity } from "../agent-operation-activity";
import { AgentWorkspacePanel } from "../agent-workspace-panel";
import { AgentGenerations } from "../agent-generations";
import type { AgentFormProps } from "./profile-model";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorMode } from "./use-editor-mode";
import type { EditorSession } from "./use-editor-session";
import type { EditorDraft } from "./use-editor-draft";
import type { GenerationJobs } from "./use-generation-jobs";
import type { EditorStatus } from "./use-editor-status";
import type { EditorArtwork } from "./use-artwork";
import styles from "../agent-workspace.module.css";

interface Controls {
  profile: EditorProfile;
  mode: EditorMode;
  draft: EditorDraft;
  jobs: GenerationJobs;
  status: EditorStatus;
  streamlinedGuidedCreate: boolean;
}

export function EditorPreferences({
  profile,
  disabled,
}: {
  profile: EditorProfile;
  disabled: boolean;
}) {
  const {
    currentSnapshot: { gender, voiceId, modelPreference },
    update,
    selectModel,
  } = profile;
  return (
    <section className={styles.preferences} aria-label="Model and voice">
      <ModelPreferencePicker
        compact
        value={modelPreference}
        onChange={selectModel}
        disabled={disabled}
      />
      <AgentVoicePicker
        value={voiceId}
        onChange={(voiceId) => update({ voiceId })}
        disabled={disabled}
        defaultGenderFilter={gender === "male" || gender === "female" ? gender : "all"}
      />
    </section>
  );
}

export function EditorHeader({
  entryArtwork,
  publicPreview = false,
  profile,
  mode,
  draft,
  jobs,
  status,
  session,
  streamlinedGuidedCreate,
  suppressReplacedDraft = false,
}: Controls &
  Pick<AgentFormProps, "entryArtwork" | "publicPreview"> & {
    session: EditorSession;
    suppressReplacedDraft?: boolean;
  }) {
  const { authReady, anonymous, conversation } = session;
  const {
    currentSnapshot: { name },
    dirty,
  } = profile;
  const { activityOpen, setActivityOpen, guided, isEditing, focusedEntry, switchMode } = mode;
  const {
    pendingRestore,
    restoreAlternatives,
    unreadableDraft,
    requestAccount,
    requestCancel,
    closeEditor,
  } = draft;
  const { candidateImage, generationBusy, uploading, unfinishedReplacement } = jobs;
  const { activityCount } = status;
  const hasDiscardableDraft =
    !suppressReplacedDraft &&
    Boolean(
      pendingRestore ||
        restoreAlternatives ||
        unreadableDraft ||
        dirty ||
        candidateImage ||
        conversation?.messages.length ||
        conversation?.input?.trim() ||
        generationBusy ||
        uploading ||
        unfinishedReplacement,
    );
  const headingTitle = suppressReplacedDraft
    ? isEditing
      ? "Edit agent"
      : "Create your agent"
    : name || (isEditing ? "Edit agent" : "Create your agent");
  return (
    <>
      {focusedEntry && entryArtwork && (
        <nav className={styles.entryBack} aria-label="Entry navigation">
          <button type="button" onClick={closeEditor}>
            ← Back to {entryArtwork.destination}
          </button>
        </nav>
      )}
      <header className={styles.heading} hidden={focusedEntry}>
        <h1>{headingTitle}</h1>
        <div className={styles.headerActions}>
          {!suppressReplacedDraft && streamlinedGuidedCreate && activityCount > 0 && (
            <button
              type="button"
              className={styles.activityTrigger}
              aria-label="Activity"
              aria-haspopup="dialog"
              aria-expanded={activityOpen}
              onClick={() => setActivityOpen(true)}
            >
              Activity <span>{activityCount}</span>
            </button>
          )}
          <div className={styles.modes} aria-label="Editing mode">
            <button type="button" aria-pressed={guided} onClick={() => switchMode("guided")}>
              Guided
            </button>
            <button
              type="button"
              aria-pressed={!guided}
              disabled={publicPreview && !authReady}
              onClick={() => (anonymous ? requestAccount() : switchMode("advanced"))}
            >
              Advanced
            </button>
          </div>
          {streamlinedGuidedCreate && hasDiscardableDraft && (
            <button type="button" onClick={requestCancel}>
              Discard
            </button>
          )}
          <button type="button" onClick={closeEditor}>
            Close
          </button>
        </div>
      </header>
    </>
  );
}

export function EditorFooter({
  initial,
  draftScope,
  profile,
  mode,
  draft,
  jobs,
  status,
  artwork,
  streamlinedGuidedCreate,
  reviewDisabled,
}: Controls &
  Pick<AgentFormProps, "initial" | "draftScope"> & {
    artwork: EditorArtwork;
    reviewDisabled: boolean;
  }) {
  const {
    dirty,
    headConfirmationRequired,
    currentSnapshot: { fullBodyReferenceUrl },
    missingRequired,
    artworkOnly,
  } = profile;
  const {
    focusedEntry,
    activityOpen,
    setActivityOpen,
    reviewOpen,
    setPortraitEditor,
    openPortrait,
    focusField,
  } = mode;
  const {
    pendingRestore,
    restoreAlternatives,
    draftRecovering,
    draftStorageError,
    draftPersisted,
    requestCancel,
  } = draft;
  const {
    referenceBusy,
    referenceChecking,
    profileGenerating,
    updatingFields,
    submitting,
    uploading,
    referenceStage,
    referenceStartedAt,
    generations,
    candidateImage,
  } = jobs;
  const {
    activityCount,
    activeIssue,
    issueNotice,
    currentGenerationLabel,
    moderationState,
    moderationLabel,
  } = status;
  const { cancelGeneration, reviewGeneration } = artwork;
  return (
    <>
      <footer
        className={styles.editorFooter}
        aria-label="Editor actions"
        hidden={
          streamlinedGuidedCreate ||
          (focusedEntry &&
            !dirty &&
            !activityCount &&
            !activeIssue &&
            !referenceBusy &&
            !pendingRestore &&
            !restoreAlternatives)
        }
      >
        <div className={styles.footerStatus}>
          {!streamlinedGuidedCreate && activeIssue && !reviewOpen && !activityOpen ? (
            issueNotice
          ) : (
            <>
              <div role="status" className={styles.footerMessage}>
                {profileGenerating ? (
                  updatingFields.length ? (
                    "Updating draft text…"
                  ) : (
                    "Thinking…"
                  )
                ) : focusedEntry && submitting ? (
                  <AgentOperationActivity stage="save" startedAt={null} />
                ) : !referenceChecking && (uploading || referenceBusy) ? (
                  <AgentOperationActivity
                    stage={uploading ? "upload" : referenceStage}
                    startedAt={referenceStartedAt}
                  />
                ) : headConfirmationRequired && !focusedEntry ? (
                  <>
                    <span>Headshot needs confirmation </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (!fullBodyReferenceUrl) return;
                        setPortraitEditor({
                          sourceUrl: fullBodyReferenceUrl,
                          continueToSubmission: true,
                        });
                      }}
                    >
                      Confirm headshot
                    </button>
                  </>
                ) : currentGenerationLabel ? (
                  <span>{currentGenerationLabel}</span>
                ) : generations.loading ? (
                  "Checking image requests…"
                ) : moderationLabel ? (
                  <span>{moderationLabel}</span>
                ) : (dirty || candidateImage) && missingRequired.length ? (
                  <>
                    <span>Required fields </span>
                    <button
                      type="button"
                      aria-label="Complete required fields"
                      onClick={() => setActivityOpen(true)}
                    >
                      Complete
                    </button>
                  </>
                ) : (
                  ""
                )}
              </div>
              {(!focusedEntry ||
                dirty ||
                draftRecovering ||
                pendingRestore ||
                restoreAlternatives) && (
                <span>
                  {draftRecovering && !draftStorageError
                    ? "Loading draft…"
                    : pendingRestore || restoreAlternatives
                      ? "Draft available"
                      : dirty || candidateImage
                        ? draftPersisted
                          ? "Draft saved"
                          : draftStorageError
                            ? "Draft not saved"
                            : "Saving draft…"
                        : "No changes"}
                </span>
              )}
            </>
          )}
        </div>
        <button
          type="button"
          className={styles.activityTrigger}
          aria-label="Activity"
          aria-haspopup="dialog"
          aria-expanded={activityOpen}
          onClick={() => setActivityOpen(true)}
        >
          Activity <span>{activityCount}</span>
        </button>
        <div className={styles.footerActions}>
          {!focusedEntry && (
            <button type="button" onClick={requestCancel}>
              Cancel
            </button>
          )}
          {!focusedEntry && (
            <button type="submit" className={styles.primary} disabled={reviewDisabled}>
              {submitting && artworkOnly && !candidateImage
                ? "Saving…"
                : artworkOnly && dirty && !candidateImage
                  ? headConfirmationRequired
                    ? "Review artwork"
                    : "Save artwork"
                  : "Review"}
            </button>
          )}
        </div>
      </footer>
      <AgentWorkspacePanel
        open={activityOpen}
        title="Activity"
        onClose={() => setActivityOpen(false)}
      >
        {moderationLabel && (
          <section className={styles.panelSection}>
            <h3>{moderationLabel}</h3>
            <p>
              {initial?.ownerContent?.reviewMessage ??
                (initial?.ownerContent?.submitted?.disposition === "rejected"
                  ? "Edit this submission before saving it again."
                  : moderationState === "held"
                    ? "This submission needs moderator review."
                    : "Your latest submission is being reviewed.")}
            </p>
          </section>
        )}
        {activeIssue && issueNotice}
        <AgentGenerations
          currentAgentId={initial?.id}
          currentDraftScope={draftScope}
          rows={generations.rows}
          onCancelled={(row) => void cancelGeneration(row).then(() => setActivityOpen(false))}
          onReview={(row) => void reviewGeneration(row).then(() => setActivityOpen(false))}
          disabled={submitting}
        />
        {headConfirmationRequired && (
          <p role="status" className="text-sm text-amber-200">
            The new artwork needs a confirmed headshot.{" "}
            <button
              type="button"
              className="underline"
              onClick={() => {
                setActivityOpen(false);
                openPortrait(fullBodyReferenceUrl);
              }}
            >
              Confirm headshot
            </button>
          </p>
        )}{" "}
        {(dirty || candidateImage) && missingRequired.length > 0 && (
          <p className={styles.requiredHint}>
            Before review, add{" "}
            {missingRequired.map((field, index) => (
              <span key={field}>
                {index > 0 ? ", " : ""}
                <button type="button" onClick={() => focusField(field)}>
                  {field}
                </button>
              </span>
            ))}
            .
          </p>
        )}
        {!activityCount && !missingRequired.length && (
          <p role={referenceBusy || profileGenerating ? "status" : undefined}>
            {referenceBusy
              ? "Starting image…"
              : profileGenerating
                ? "Updating draft text…"
                : "No activity."}
          </p>
        )}
      </AgentWorkspacePanel>
    </>
  );
}
