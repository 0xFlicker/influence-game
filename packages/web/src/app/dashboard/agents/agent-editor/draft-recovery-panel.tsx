import { agentModelLabel } from "@/components/agent-model-label";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { reviewLabels, type DraftConflict } from "./profile-model";
import type { EditorDraft } from "./use-editor-draft";
import type { EditorProfile } from "./use-editor-profile";
import styles from "../agent-workspace.module.css";

const conflictLabels = {
  ...reviewLabels,
  images: "Artwork and portrait",
  modelPreference: "Preferred model",
  voiceId: "Voice",
} satisfies Record<DraftConflict, string>;

export function DraftRecoveryPanel({
  draft,
  profile,
}: {
  draft: EditorDraft;
  profile: EditorProfile;
}) {
  const { initialSnapshot, currentSnapshot, undo } = profile;
  const { fullBodyReferenceUrl } = currentSnapshot;
  const {
    pendingRestore,
    restoreAlternatives,
    chooseDraft,
    restoreConflict,
    applyDraft,
    remoteReady,
    clearStoredDraft,
    draftConflicts,
    resolveConflict,
  } = draft;
  return (
    <>
      {restoreAlternatives && (
        <section className={styles.review} aria-label="Choose draft">
          <h2>Two drafts differ</h2>
          <p>Choose which version to resume. Saving it will replace the other account draft.</p>
          {(["tab", "account"] as const).map((source) => {
            const draft = restoreAlternatives[source];
            return (
              <section key={source}>
                <h3>
                  {source === "tab" ? "This tab" : "Account"}:{" "}
                  {draft.current.name || "Untitled agent"}
                </h3>
                <p className={styles.hint}>Saved {new Date(draft.savedAt).toLocaleString()}</p>
                <details>
                  <summary>Contents</summary>
                  {(
                    [
                      "personality",
                      "backstory",
                      "strategyStyle",
                      "werewolfStrategyStyle",
                      "visualDesign",
                      "performanceInstructions",
                    ] as const
                  ).map(
                    (field) =>
                      draft.current[field] && (
                        <p
                          key={field}
                          className="whitespace-pre-wrap ph-no-capture"
                          data-analytics-mask
                        >
                          <strong>{reviewLabels[field]}</strong> {draft.current[field]}
                        </p>
                      ),
                  )}
                  <p>
                    {agentModelLabel(draft.current.modelPreference) ?? "House choice"} ·{" "}
                    {PLAYER_VOICES.find((voice) => voice.id === draft.current.voiceId)?.name ??
                      "Automatic voice"}
                  </p>
                  {draft.current.fullBodyReferenceUrl && (
                    <OwnedCharacterImage
                      src={draft.current.fullBodyReferenceUrl}
                      alt={draft.current.name || "Draft artwork"}
                      className="max-h-64 w-full object-contain"
                    />
                  )}
                </details>
                <button type="button" onClick={() => chooseDraft(draft)}>
                  {source === "tab" ? "Tab" : "Account"}
                </button>
              </section>
            );
          })}
        </section>
      )}
      {pendingRestore && !restoreAlternatives && (
        <section
          className="mb-6 rounded-xl border border-phase/30 bg-phase/10 p-4"
          aria-label="Saved local draft"
        >
          <p className="text-sm font-semibold text-text-primary">
            {restoreConflict
              ? "A local draft was saved from an earlier Agent version."
              : "A local draft is available."}
          </p>
          <p className="mt-1 text-xs leading-5 text-white/55">
            Saved {new Date(pendingRestore.savedAt).toLocaleString()}. Apply it to the editor, or
            clear it to keep working from this version.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={applyDraft}
              disabled={!remoteReady}
              className="influence-button-primary min-h-11 rounded-lg px-4 text-sm font-semibold"
            >
              Resume
            </button>
            <button
              type="button"
              onClick={clearStoredDraft}
              className="influence-button-secondary min-h-11 rounded-lg px-4 text-sm"
            >
              Discard
            </button>
          </div>
        </section>
      )}
      {!!draftConflicts.length && (
        <section className={styles.review} aria-label="Draft conflicts">
          <h2>Resolve draft conflicts</h2>
          <p>
            These fields changed both in your draft and in the saved agent. Choose which value to
            keep.
          </p>
          {draftConflicts.map((field) => (
            <div className={styles.change} key={field}>
              <h3>{conflictLabels[field]}</h3>
              {field === "images" ? (
                <div className={styles.candidate}>
                  {initialSnapshot.fullBodyReferenceUrl && (
                    <OwnedCharacterImage
                      src={initialSnapshot.fullBodyReferenceUrl}
                      alt="Current saved artwork"
                    />
                  )}
                  {fullBodyReferenceUrl && (
                    <OwnedCharacterImage src={fullBodyReferenceUrl} alt="Restored draft artwork" />
                  )}
                </div>
              ) : (
                <>
                  <del className="ph-no-capture" data-analytics-mask>
                    {JSON.stringify(initialSnapshot[field])}
                  </del>
                  <ins className="ph-no-capture" data-analytics-mask>
                    {JSON.stringify(currentSnapshot[field])}
                  </ins>
                </>
              )}
              <button type="button" onClick={() => resolveConflict(field)}>
                Keep
              </button>
              <button
                type="button"
                onClick={() => {
                  undo(field);
                  resolveConflict(field);
                }}
              >
                Current
              </button>
            </div>
          ))}
        </section>
      )}
    </>
  );
}
