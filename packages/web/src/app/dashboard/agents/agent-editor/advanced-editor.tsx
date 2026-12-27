import { advancedSections as sections, type AgentFormProps } from "./profile-model";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorMode } from "./use-editor-mode";
import type { GenerationJobs } from "./use-generation-jobs";
import { IdentityFields, CharacterFields } from "./character-fields";
import { StrategyFields } from "./strategy-fields";
import { AppearanceFields } from "./appearance-fields";
import styles from "../agent-workspace.module.css";

export function AdvancedEditor({
  profile,
  mode,
  jobs,
  strategyComparison,
  showLiveChanges = false,
  completeMissingDetails,
  generateReference,
  artworkBlocked,
  draftRecovering,
}: {
  profile: EditorProfile;
  mode: EditorMode;
  jobs: GenerationJobs;
  strategyComparison?: AgentFormProps["strategyComparison"];
  showLiveChanges?: boolean;
  completeMissingDetails: () => Promise<void>;
  generateReference: () => Promise<boolean | undefined>;
  artworkBlocked: boolean;
  draftRecovering: boolean;
}) {
  const { guided, advancedSection, setAdvancedSection, refine, isEditing } = mode;
  const {
    generationBusy,
    submitting,
    uploading,
    textActivity,
    imageGenerationBlocked,
    referenceBusy,
    referenceRequestId,
    candidateImage,
  } = jobs;
  const fields = { profile, textActivity, refine };
  return (
    <div hidden={guided} className={guided ? "hidden" : styles.advancedContent}>
      <div className={styles.tabHeader}>
        <div
          className={styles.sectionNav}
          role="tablist"
          aria-label="Agent sections"
          onKeyDown={(event) => {
            const count = sections.length;
            const index = sections.indexOf(advancedSection);
            const next =
              event.key === "ArrowRight"
                ? (index + 1) % count
                : event.key === "ArrowLeft"
                  ? (index + count - 1) % count
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? count - 1
                      : null;
            if (next === null) return;
            event.preventDefault();
            setAdvancedSection(sections[next]!);
            document.getElementById(`agent-tab-${sections[next]}`)?.focus();
          }}
        >
          {sections.map((section) => (
            <button
              type="button"
              key={section}
              role="tab"
              id={`agent-tab-${section}`}
              aria-controls="agent-editor-panel"
              aria-selected={advancedSection === section}
              tabIndex={advancedSection === section ? 0 : -1}
              onClick={() => setAdvancedSection(section)}
            >
              {section[0].toUpperCase() + section.slice(1)}
            </button>
          ))}
        </div>
        {profile.missingRequired.length > 0 && (
          <button
            type="button"
            className={styles.complete}
            disabled={generationBusy}
            onClick={() => void completeMissingDetails()}
          >
            Complete
          </button>
        )}
      </div>
      <div
        id="agent-editor-panel"
        role="tabpanel"
        aria-labelledby={`agent-tab-${advancedSection}`}
        tabIndex={0}
        className={styles.tabPanel}
      >
        <IdentityFields
          profile={profile}
          textActivity={textActivity}
          hidden={advancedSection !== "character"}
          disabled={generationBusy || submitting}
        />
        <div className={styles.fields}>
          <StrategyFields
            {...fields}
            hidden={advancedSection !== "strategy"}
            strategyComparison={strategyComparison}
            showLiveChanges={showLiveChanges}
          />
          <CharacterFields {...fields} hidden={advancedSection !== "character"} />
          <AppearanceFields
            {...fields}
            hidden={advancedSection !== "appearance"}
            isEditing={isEditing}
            generateReference={generateReference}
            referenceBusy={referenceBusy}
            hasRequest={Boolean(referenceRequestId)}
            hasCandidate={Boolean(candidateImage)}
            disabled={
              draftRecovering ||
              imageGenerationBlocked ||
              generationBusy ||
              artworkBlocked ||
              uploading ||
              submitting ||
              !profile.currentSnapshot.name.trim()
            }
          />
        </div>
      </div>
    </div>
  );
}
