import { OwnedCharacterImage } from "@/components/owned-character-image";
import { CharacterFormation } from "../character-formation";
import { CharacterPortraitEditor } from "../character-portrait-editor";
import { AgentOperationActivity } from "../agent-operation-activity";
import type { AgentFormProps } from "./profile-model";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorMode } from "./use-editor-mode";
import type { GenerationJobs } from "./use-generation-jobs";
import type { EditorDraft } from "./use-editor-draft";
import type { EditorArtwork } from "./use-artwork";
import type { EditorSubmission } from "./use-submission";
import type { EditorStatus } from "./use-editor-status";
import styles from "../agent-workspace.module.css";

interface ArtworkProps {
  profile: EditorProfile;
  mode: EditorMode;
  submission: EditorSubmission;
  jobs: GenerationJobs;
}

export function EditorArtStage({
  initial,
  entryArtwork,
  submitLabel,
  profile,
  mode,
  artwork,
  jobs,
  draft,
  submission,
  status,
}: ArtworkProps &
  Pick<AgentFormProps, "initial" | "entryArtwork" | "submitLabel"> & {
    artwork: EditorArtwork;
    draft: EditorDraft;
    status: EditorStatus;
  }) {
  const {
    headConfirmationRequired,
    currentSnapshot: { name, fullBodyReferenceUrl, explicitAvatarUrl: avatarUrl },
    hasProfileChanges,
    missingRequired,
  } = profile;
  const { focusedEntry, openPortrait, setEditProfile, setGuided, refine } = mode;
  const { candidateImage, referenceBusy, imageGenerationBlocked, submitting, referenceRequestId } =
    jobs;
  const { draftRecovering, pendingRestore, unreadableDraft } = draft;
  const { generateReference, decideCandidate, suggestedArtwork, candidateBriefChanged } = artwork;
  const { artworkBlocked, entryCandidateBlocked, entryCandidateSaveDisabled, reviewDisabled } =
    submission;
  const { imageStage, imageUpdating } = status;
  const entryBody = focusedEntry
    ? (candidateImage?.fullBodyReferenceUrl ?? fullBodyReferenceUrl)
    : null;
  const entryPortrait = candidateImage
    ? suggestedArtwork?.avatarUrl
    : headConfirmationRequired
      ? null
      : avatarUrl;
  const candidateActions = (
    <div className={styles.footerActions}>
      <button
        type="button"
        className={styles.primary}
        onClick={() => void decideCandidate("selected")}
      >
        Select
      </button>
      <button type="button" onClick={() => void decideCandidate("discarded")}>
        Discard
      </button>
    </div>
  );
  return (
    <>
      {focusedEntry && entryArtwork && (
        <section className={styles.entryCopy}>
          <div className={styles.entryIntro}>
            <p className={styles.entryTarget}>{entryArtwork.target}</p>
            <h1>
              {candidateImage
                ? suggestedArtwork
                  ? "Review artwork"
                  : "Set the head and portrait"
                : fullBodyReferenceUrl
                  ? headConfirmationRequired
                    ? "Confirm the portrait"
                    : "Artwork ready to save"
                  : "Add a full‑body image"}
            </h1>
            {(candidateImage || !fullBodyReferenceUrl) && (
              <p>
                {candidateImage
                  ? suggestedArtwork
                    ? "Check the full-body image and headshot before saving."
                    : "Place the head box and crop the portrait."
                  : "Generate a head-to-toe image to use this agent in games."}
              </p>
            )}
            <div className={styles.entryAgent}>
              {(initial?.transparentAvatarUrl ?? initial?.avatarUrl) && (
                <OwnedCharacterImage
                  src={(initial?.transparentAvatarUrl ?? initial?.avatarUrl)!}
                  alt=""
                />
              )}
              <div>
                <strong>{name}</strong>
                {(initial?.transparentAvatarUrl ?? initial?.avatarUrl) && (
                  <span>Current portrait</span>
                )}
              </div>
            </div>
          </div>
          {!candidateImage && !fullBodyReferenceUrl && (
            <button
              type="button"
              className={styles.primary}
              disabled={
                draftRecovering ||
                imageGenerationBlocked ||
                unreadableDraft ||
                Boolean(pendingRestore) ||
                referenceBusy ||
                artworkBlocked ||
                submitting ||
                !name.trim()
              }
              onClick={() => void generateReference()}
            >
              {referenceBusy
                ? "Generating image…"
                : referenceRequestId
                  ? "Retry image"
                  : "Generate image"}
            </button>
          )}
          {candidateImage && candidateBriefChanged && (
            <p>
              The character brief changed during generation. Check that the image still fits before
              using it.
            </p>
          )}
          {candidateImage && (
            <div className={styles.footerActions}>
              {suggestedArtwork && (
                <button
                  type="submit"
                  className={styles.primary}
                  disabled={entryCandidateSaveDisabled}
                >
                  {hasProfileChanges ? "Review" : submitLabel}
                </button>
              )}
              <button
                type="button"
                className={suggestedArtwork ? undefined : styles.primary}
                disabled={entryCandidateBlocked}
                onClick={async () => {
                  const selected = await decideCandidate("selected", Boolean(suggestedArtwork));
                  if (selected && suggestedArtwork)
                    openPortrait(suggestedArtwork.fullBodyReferenceUrl);
                }}
              >
                {suggestedArtwork ? "Adjust portrait" : "Set portrait"}
              </button>
              <button type="button" onClick={() => void decideCandidate("discarded")}>
                Discard
              </button>
            </div>
          )}
          {fullBodyReferenceUrl &&
            !candidateImage &&
            (headConfirmationRequired ? (
              <button
                type="button"
                className={styles.primary}
                onClick={() => openPortrait(fullBodyReferenceUrl)}
              >
                Confirm portrait
              </button>
            ) : (
              <div className={styles.footerActions}>
                <button
                  type="submit"
                  className={styles.primary}
                  disabled={reviewDisabled || headConfirmationRequired}
                >
                  {hasProfileChanges ? "Review" : submitLabel}
                </button>
                <button type="button" onClick={() => openPortrait(fullBodyReferenceUrl)}>
                  Adjust portrait
                </button>
              </div>
            ))}
          {entryArtwork.destination !== "agents" && (
            <p className={styles.entryHint}>
              {entryArtwork.destination === "lobby"
                ? "We’ll try to join this lobby after saving. The lobby can fill or start while you’re getting ready."
                : "We’ll try to join Daily Free after saving."}
            </p>
          )}
          {missingRequired.length > 0 && !draftRecovering && (
            <button
              type="button"
              onClick={() => {
                setEditProfile(true);
                setGuided(false);
              }}
            >
              Complete required profile details
            </button>
          )}
        </section>
      )}
      <aside className={styles.art}>
        {" "}
        <div
          className={styles.artStage}
          data-image-updating={imageUpdating || undefined}
          aria-busy={imageUpdating}
        >
          {entryBody ? (
            <div className={styles.entryArtPreview} data-has-portrait={Boolean(entryPortrait)}>
              <figure>
                <OwnedCharacterImage
                  src={entryBody}
                  alt={candidateImage ? "New artwork candidate" : `${name} full-body artwork`}
                />
                <figcaption>Full-body image</figcaption>
              </figure>
              {entryPortrait && (
                <figure>
                  <OwnedCharacterImage src={entryPortrait} alt={`${name} headshot preview`} />
                  <figcaption>Headshot</figcaption>
                </figure>
              )}
            </div>
          ) : candidateImage ? null : fullBodyReferenceUrl || (avatarUrl && !focusedEntry) ? (
            <OwnedCharacterImage
              src={
                fullBodyReferenceUrl
                  ? fullBodyReferenceUrl === initial?.fullBodyReferenceUrl
                    ? (initial?.transparentBodyUrl ?? fullBodyReferenceUrl)
                    : fullBodyReferenceUrl
                  : avatarUrl === initial?.avatarUrl
                    ? (initial?.transparentAvatarUrl ?? avatarUrl!)
                    : avatarUrl!
              }
              alt={name || "Character"}
            />
          ) : referenceBusy ? (
            <CharacterFormation name={name} />
          ) : null}
          {candidateImage && !focusedEntry && (
            <div className={styles.candidateReady}>
              <h2>Artwork ready</h2>
              <div
                className={styles.artComparison}
                data-compare={Boolean(fullBodyReferenceUrl || avatarUrl)}
              >
                {(fullBodyReferenceUrl || avatarUrl) && (
                  <figure>
                    <OwnedCharacterImage
                      src={
                        fullBodyReferenceUrl === initial?.fullBodyReferenceUrl
                          ? (initial?.transparentBodyUrl ??
                            fullBodyReferenceUrl ??
                            (avatarUrl === initial?.avatarUrl
                              ? initial?.transparentAvatarUrl
                              : null) ??
                            avatarUrl!)
                          : (fullBodyReferenceUrl ??
                            (avatarUrl === initial?.avatarUrl
                              ? initial?.transparentAvatarUrl
                              : null) ??
                            avatarUrl!)
                      }
                      alt="Current selected artwork"
                    />
                    <figcaption>Current</figcaption>
                  </figure>
                )}
                <figure>
                  <OwnedCharacterImage
                    src={candidateImage.fullBodyReferenceUrl}
                    alt="New artwork candidate"
                  />
                  <figcaption>New</figcaption>
                </figure>
              </div>
              {candidateBriefChanged && (
                <p>
                  The character brief changed during preparation. Compare this image with your
                  current appearance before selecting it.
                </p>
              )}
              {candidateActions}
            </div>
          )}
          {imageUpdating && Boolean(fullBodyReferenceUrl || avatarUrl || candidateImage) && (
            <span className={styles.artActivity} aria-hidden="true">
              <span className={styles.activityDot} />
              <AgentOperationActivity stage={imageStage} startedAt={null} />
            </span>
          )}
        </div>
        <div className={styles.artActions} hidden={focusedEntry}>
          <button
            type="button"
            disabled={
              draftRecovering ||
              imageGenerationBlocked ||
              unreadableDraft ||
              Boolean(pendingRestore) ||
              referenceBusy ||
              artworkBlocked ||
              submitting ||
              !name.trim()
            }
            onClick={() => void generateReference(undefined, "create")}
          >
            {referenceRequestId ? "Retry" : "Generate"}
          </button>
          {fullBodyReferenceUrl && (
            <button
              type="button"
              disabled={referenceBusy || artworkBlocked || submitting}
              onClick={() => refine("visualDesign")}
            >
              Revise
            </button>
          )}
          <button
            type="button"
            disabled={(!fullBodyReferenceUrl && !avatarUrl) || submitting}
            onClick={() => openPortrait(fullBodyReferenceUrl ?? avatarUrl)}
          >
            Portrait
          </button>
        </div>
      </aside>
    </>
  );
}

export function PortraitDialog({ profile, mode, jobs, submission }: ArtworkProps) {
  const {
    artworkOnly,
    currentSnapshot: { name, portraitCrop, headPosition, headSuggestion, fullBodyReferenceUrl },
    update,
  } = profile;
  const { portraitEditor, setPortraitEditor, guided, focusedEntry, openReview } = mode;
  const { setUploading, setUnfinishedReplacement, setReferenceError } = jobs;
  const { submissionBlockedExceptUpload, submitDraft, revealAcceptLabel } = submission;
  if (!portraitEditor) return null;
  return (
    <CharacterPortraitEditor
      key={portraitEditor.sourceUrl}
      fullScreen={guided || focusedEntry}
      sourceUrl={portraitEditor.sourceUrl}
      initialCrop={portraitCrop}
      initialHead={headPosition ?? headSuggestion}
      confirmHead={portraitEditor.sourceUrl === fullBodyReferenceUrl}
      actionLabel={
        portraitEditor.continueToSubmission &&
        !submissionBlockedExceptUpload &&
        (artworkOnly || portraitEditor.submitDirectlyOnApply)
          ? portraitEditor.submitDirectlyOnApply
            ? revealAcceptLabel
            : "Save artwork"
          : undefined
      }
      name={name}
      onClose={() => setPortraitEditor(null)}
      onPendingChange={setUploading}
      onFailure={() => setUnfinishedReplacement(true)}
      onApply={(result) => {
        update({
          explicitAvatarUrl: result.avatarUrl,
          portraitCrop: result.portraitCrop,
          ...(portraitEditor.sourceUrl === fullBodyReferenceUrl
            ? { headPosition: result.headPosition, headSuggestion: null }
            : {}),
        });
        setUnfinishedReplacement(false);
        setReferenceError(null);
        if (!portraitEditor.continueToSubmission || submissionBlockedExceptUpload) return;
        if (artworkOnly || portraitEditor.submitDirectlyOnApply) {
          void submitDraft({
            portrait: {
              explicitAvatarUrl: result.avatarUrl,
              portraitCrop: result.portraitCrop,
              headPosition: result.headPosition,
              headSuggestion: null,
            },
          });
        } else {
          openReview();
        }
      }}
    />
  );
}
