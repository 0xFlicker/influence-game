import { useEffect, useRef, type ReactNode, type KeyboardEvent } from "react";
import { agentModelLabel } from "@/components/agent-model-label";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { getPersonaLabel } from "@/lib/personas";
import { AGENT_GENDER_OPTIONS, type PersonaKey, type SavedAgent } from "@/lib/api";
import { imagesChanged, reviewFields, reviewLabels } from "./profile-model";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorSubmission } from "./use-submission";
import styles from "../agent-workspace.module.css";

function reviewFieldValue(field: string, value: string | null | undefined, empty: string) {
  if (!value) return empty;
  if (field === "personaKey") return getPersonaLabel(value as PersonaKey);
  if (field === "gender")
    return AGENT_GENDER_OPTIONS.find((option) => option.value === value)?.label ?? value;
  return value;
}

function useDialogFocus(type: "review" | "discard", onClose: () => void) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    if (type === "review") {
      ref.current?.focus();
      document.body.style.overflow = "hidden";
    } else {
      ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    }
    return () => {
      if (type === "review") document.body.style.overflow = overflow;
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [type]);
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const buttons = ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    if (!buttons?.length) return;
    const first = buttons[0],
      last = buttons[buttons.length - 1];
    if (
      event.shiftKey &&
      (document.activeElement === first || document.activeElement === ref.current)
    ) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
  return { ref, onKeyDown };
}

export function ReviewDialog({
  initial,
  submitLabel,
  profile,
  submission,
  referenceBusy,
  submitting,
  issueNotice,
  onClose,
}: {
  initial?: SavedAgent;
  submitLabel?: string;
  profile: EditorProfile;
  submission: EditorSubmission;
  referenceBusy: boolean;
  submitting: boolean;
  issueNotice: ReactNode;
  onClose: () => void;
}) {
  const dialog = useDialogFocus("review", onClose);
  const isEditing = Boolean(initial);
  const {
    initialSnapshot,
    currentSnapshot,
    modelAuthorizationTouched,
    undo,
    headConfirmationRequired,
  } = profile;
  const { modelPreference, voiceId, explicitAvatarUrl: avatarUrl } = currentSnapshot;
  const { reviewDisabled, submitDraft } = submission;
  return (
    <div className={styles.reviewBackdrop}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-review-title"
        {...dialog}
        tabIndex={-1}
        className={styles.review}
        aria-label="Review changes"
      >
        <h2 id="agent-review-title">{isEditing ? "Review changes" : "Review character"}</h2>
        {reviewFields
          .filter((field) => currentSnapshot[field] !== initialSnapshot[field])
          .map((field) => {
            const privateField = field !== "name" && field !== "gender" && field !== "personaKey";
            const mask = privateField
              ? { className: "ph-no-capture", "data-analytics-mask": "" }
              : {};
            return (
              <div className={styles.change} key={field}>
                <header>
                  <strong>{reviewLabels[field]}</strong>
                  <button type="button" onClick={() => undo(field)}>
                    Undo
                  </button>
                </header>
                <del {...mask}>{reviewFieldValue(field, initialSnapshot[field], "Not set")}</del>
                <ins {...mask}>{reviewFieldValue(field, currentSnapshot[field], "Cleared")}</ins>
              </div>
            );
          })}
        {(JSON.stringify(modelPreference) !== JSON.stringify(initialSnapshot.modelPreference) ||
          modelAuthorizationTouched) && (
          <div className={styles.change}>
            <header>
              <strong>Preferred model</strong>
              <button type="button" onClick={() => undo("modelPreference")}>
                Undo
              </button>
            </header>
            <del>{agentModelLabel(initialSnapshot.modelPreference) ?? "House choice"}</del>
            <ins>{agentModelLabel(modelPreference) ?? "House choice"}</ins>
          </div>
        )}
        {voiceId !== (initialSnapshot.voiceId ?? null) && (
          <div className={styles.change}>
            <header>
              <strong>Voice</strong>
              <button type="button" onClick={() => undo("voiceId")}>
                Undo
              </button>
            </header>
            <del>
              {PLAYER_VOICES.find((voice) => voice.id === initialSnapshot.voiceId)?.name ??
                "Automatic"}
            </del>
            <ins>{PLAYER_VOICES.find((voice) => voice.id === voiceId)?.name ?? "Automatic"}</ins>
          </div>
        )}
        {imagesChanged(currentSnapshot, initialSnapshot) && (
          <div className={styles.change}>
            <h3>Artwork and portrait</h3>
            <div className={styles.candidate}>
              {initialSnapshot.explicitAvatarUrl && (
                <OwnedCharacterImage
                  src={
                    initialSnapshot.explicitAvatarUrl === initial?.avatarUrl
                      ? (initial?.transparentAvatarUrl ?? initialSnapshot.explicitAvatarUrl)
                      : initialSnapshot.explicitAvatarUrl
                  }
                  alt="Previous portrait"
                />
              )}
              {avatarUrl && (
                <OwnedCharacterImage
                  src={
                    avatarUrl === initial?.avatarUrl
                      ? (initial?.transparentAvatarUrl ?? avatarUrl)
                      : avatarUrl
                  }
                  alt="Selected portrait"
                />
              )}
            </div>
            <button type="button" onClick={() => undo("images")}>
              Undo
            </button>
          </div>
        )}
        {referenceBusy && (
          <p role="status">
            Image preparation continues. This submission uses the selected artwork.
          </p>
        )}
        {issueNotice}
        <p className={styles.hint}>Your changes will be automatically reviewed.</p>
        <div className={styles.footer}>
          <button type="button" onClick={onClose}>
            Back
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={reviewDisabled || headConfirmationRequired}
            onClick={() => void submitDraft()}
          >
            {submitting ? "Saving…" : (submitLabel ?? (isEditing ? "Save" : "Create"))}
          </button>
        </div>
      </section>
    </div>
  );
}

export function DiscardDialog({
  isEditing,
  onClose,
  confirmCancel,
}: {
  isEditing: boolean;
  onClose: () => void;
  confirmCancel: () => Promise<boolean>;
}) {
  const dialog = useDialogFocus("discard", onClose);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="presentation"
    >
      <section
        {...dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="discard-agent-title"
        className="influence-modal w-full max-w-md rounded-2xl p-6"
      >
        <h2 id="discard-agent-title" className="text-lg font-semibold text-text-primary">
          Discard draft?
        </h2>
        <p className="mt-2 text-sm leading-6 text-white/55">
          Unsaved changes and new artwork will be removed.
          {isEditing && " Your saved agent stays."}
        </p>
        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="influence-button-secondary min-h-11 flex-1 rounded-lg px-4 text-sm"
          >
            Back
          </button>
          <button
            type="button"
            onClick={confirmCancel}
            className="min-h-11 flex-1 rounded-lg border border-red-300/25 bg-red-400/10 px-4 text-sm font-semibold text-red-200 hover:bg-red-400/15"
          >
            Discard
          </button>
        </div>
      </section>
    </div>
  );
}
