import { AGENT_PROFILE_LIMITS } from "@influence/engine/agent-profile-contract";
import { GrowingTextarea } from "../growing-textarea";
import { imagesChanged } from "./profile-model";
import type { EditorMode } from "./use-editor-mode";
import type { EditorProfile } from "./use-editor-profile";
import type { GenerationJobs } from "./use-generation-jobs";
import styles from "../agent-workspace.module.css";

export function AppearanceFields({
  profile,
  textActivity,
  hidden,
  refine,
  isEditing,
  referenceBusy,
  hasRequest,
  hasCandidate,
  generateReference,
  disabled,
}: {
  profile: EditorProfile;
  textActivity: GenerationJobs["textActivity"];
  hidden: boolean;
  refine: EditorMode["refine"];
  isEditing: boolean;
  referenceBusy: boolean;
  hasRequest: boolean;
  hasCandidate: boolean;
  generateReference: () => Promise<boolean | undefined>;
  disabled: boolean;
}) {
  const { initialSnapshot, currentSnapshot, edit } = profile;
  const { performanceInstructions, visualDesign } = currentSnapshot;
  return (
    <section hidden={hidden} className="influence-panel rounded-2xl p-5 sm:p-6">
      <label htmlFor="agent-performance" className="text-base font-semibold text-text-primary">
        Character performance
      </label>
      <button
        type="button"
        className={styles.refineLink}
        aria-label="Refine Performance"
        onClick={() => refine("performanceInstructions")}
      >
        Refine
      </button>
      <p id="agent-performance-help" className="mt-1 text-sm leading-6 text-white/45">
        How your character carries themselves: posture, gestures, mannerisms, movement and vocal
        delivery.
      </p>
      <GrowingTextarea
        id="agent-performance"
        {...textActivity("performanceInstructions")}
        value={performanceInstructions}
        onChange={(event) => edit("performanceInstructions", event.target.value)}
        maxLength={AGENT_PROFILE_LIMITS.performanceInstructions}
        aria-describedby="agent-performance-help"
        className="influence-field mt-4 min-h-36 w-full rounded-xl px-4 py-4 text-base leading-7"
      />
      <label
        htmlFor="agent-visual-design"
        className="mt-5 block text-base font-semibold text-text-primary"
      >
        Visual design
      </label>
      <button
        type="button"
        className={styles.refineLink}
        aria-label="Refine Appearance"
        disabled={referenceBusy}
        onClick={() => refine("visualDesign")}
      >
        Refine
      </button>
      <p className="mt-1 text-sm leading-6 text-white/45">
        {isEditing &&
        (visualDesign ?? null) !== (initialSnapshot.visualDesign ?? null) &&
        !imagesChanged(currentSnapshot, initialSnapshot) &&
        !referenceBusy &&
        !hasCandidate
          ? "Description updated — use Generate below if you want new artwork to match."
          : "Appearance, clothing and distinctive details used when generating artwork."}
      </p>
      <GrowingTextarea
        id="agent-visual-design"
        {...textActivity("visualDesign")}
        value={visualDesign ?? ""}
        onChange={(event) => edit("visualDesign", event.target.value)}
        maxLength={8000}
        className="influence-field mt-4 min-h-28 w-full rounded-xl px-4 py-4 text-base leading-7"
      />
      <div className="mt-5">
        <h3 className="mb-3 text-sm font-semibold text-text-primary">Full-body reference</h3>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void generateReference()}
          className="mb-3 rounded-lg border border-white/20 px-4 py-2 text-sm disabled:opacity-50"
        >
          {referenceBusy ? "Generating…" : hasRequest ? "Retry" : "Generate"}
        </button>
      </div>
    </section>
  );
}
