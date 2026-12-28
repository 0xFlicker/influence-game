import { AGENT_PROFILE_LIMITS } from "@influence/engine/agent-profile-contract";
import { AGENT_GENDER_OPTIONS } from "@/lib/api";
import { ArchetypePicker } from "../archetype-picker";
import { GrowingTextarea } from "../growing-textarea";
import type { EditorMode } from "./use-editor-mode";
import type { EditorProfile } from "./use-editor-profile";
import type { GenerationJobs } from "./use-generation-jobs";
import styles from "../agent-workspace.module.css";

export function IdentityFields({
  profile,
  textActivity,
  hidden,
  disabled,
}: {
  profile: EditorProfile;
  textActivity: GenerationJobs["textActivity"];
  hidden: boolean;
  disabled: boolean;
}) {
  const {
    currentSnapshot: { name, gender, personaKey },
    edit,
    validationErrors,
  } = profile;
  return (
    <aside hidden={hidden} className={styles.identity}>
      <div className="grid gap-5 lg:grid-cols-2">
        <div>
          <label htmlFor="agent-name" className="influence-section-title block mb-2">
            Agent name
          </label>
          <input
            id="agent-name"
            {...textActivity("name")}
            type="text"
            value={name}
            onChange={(event) => edit("name", event.target.value)}
            placeholder="e.g. ShadowPlay-7"
            maxLength={AGENT_PROFILE_LIMITS.name}
            aria-invalid={Boolean(validationErrors.name)}
            aria-describedby={validationErrors.name ? "agent-name-error" : "agent-name-help"}
            className="influence-field min-h-11 w-full rounded-lg px-4 py-2.5 text-base sm:text-sm"
          />
          <p
            id={validationErrors.name ? "agent-name-error" : "agent-name-help"}
            className={styles.fieldHint}
            data-error={Boolean(validationErrors.name)}
          >
            {validationErrors.name || "The public name used in games."}
          </p>
        </div>

        <fieldset
          {...textActivity("gender")}
          aria-required="true"
          aria-describedby={validationErrors.gender ? "agent-gender-error" : "agent-gender-help"}
        >
          <legend className="influence-section-title mb-2">
            Gender{" "}
            <span className="text-red-300" aria-hidden="true">
              *
            </span>
          </legend>
          <div
            role="radiogroup"
            aria-label="Gender"
            aria-required="true"
            aria-invalid={Boolean(validationErrors.gender)}
            className="flex gap-2"
          >
            {AGENT_GENDER_OPTIONS.map(({ value, label }) => (
              <button
                id={`agent-gender-${value}`}
                key={value}
                type="button"
                role="radio"
                aria-checked={gender === value}
                data-selected={gender === value}
                onClick={() => edit("gender", value)}
                className="influence-selection-card min-h-11 min-w-0 flex-[1_1_auto] whitespace-nowrap rounded-lg px-2 text-sm influence-copy data-[selected=true]:text-text-primary"
              >
                {label}
              </button>
            ))}
          </div>
          <p
            id={validationErrors.gender ? "agent-gender-error" : "agent-gender-help"}
            className={styles.fieldHint}
            data-error={Boolean(validationErrors.gender)}
          >
            {validationErrors.gender || "Guides portrait generation. Choose one or let AI fill it."}
          </p>
        </fieldset>
        <div {...textActivity("personaKey")}>
          <ArchetypePicker
            id="agent-archetype"
            value={personaKey}
            onChange={(value) => edit("personaKey", value)}
            disabled={disabled}
          />
        </div>
      </div>
    </aside>
  );
}

export function CharacterFields({
  profile,
  textActivity,
  hidden,
  refine,
}: {
  profile: EditorProfile;
  textActivity: GenerationJobs["textActivity"];
  hidden: boolean;
  refine: EditorMode["refine"];
}) {
  const {
    currentSnapshot: { personality, backstory },
    edit,
    validationErrors,
  } = profile;
  return (
    <>
      <section hidden={hidden} className="influence-panel rounded-2xl p-5 sm:p-6">
        <div className="flex items-end justify-between gap-4">
          <div>
            <label
              htmlFor="agent-personality"
              className="text-base font-semibold text-text-primary"
            >
              Personality
            </label>
            <button
              type="button"
              className={styles.refineLink}
              aria-label="Refine Personality"
              onClick={() => refine("personality")}
            >
              Refine
            </button>
            <p id="agent-personality-help" className="mt-1 text-sm leading-6 text-white/45">
              How the Agent speaks, reacts, and behaves around other players.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-white/40">
            {personality.length}/{AGENT_PROFILE_LIMITS.personality}
          </span>
        </div>
        <GrowingTextarea
          id="agent-personality"
          {...textActivity("personality")}
          value={personality}
          onChange={(event) => edit("personality", event.target.value)}
          placeholder="Describe how your Agent behaves, speaks, and makes decisions."
          maxLength={AGENT_PROFILE_LIMITS.personality}
          aria-invalid={Boolean(validationErrors.personality)}
          aria-describedby={
            validationErrors.personality ? "agent-personality-error" : "agent-personality-help"
          }
          className="influence-field mt-4 min-h-36 w-full rounded-xl px-4 py-4 text-base leading-7"
        />
        <p
          aria-hidden={!validationErrors.personality}
          id="agent-personality-error"
          className={styles.fieldError}
        >
          {validationErrors.personality}
        </p>
      </section>

      <section hidden={hidden} className="influence-panel rounded-2xl p-5 sm:p-6">
        <div className="flex items-end justify-between gap-4">
          <div>
            <label htmlFor="agent-backstory" className="text-base font-semibold text-text-primary">
              Backstory <span className="text-sm font-normal text-white/35">optional</span>
            </label>
            <button
              type="button"
              className={styles.refineLink}
              aria-label="Refine Backstory"
              onClick={() => refine("backstory")}
            >
              Refine
            </button>
            <p id="agent-backstory-help" className="mt-1 text-sm leading-6 text-white/45">
              The history and motivation behind the Agent.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-white/40">
            {backstory.length}/{AGENT_PROFILE_LIMITS.backstory}
          </span>
        </div>
        <GrowingTextarea
          id="agent-backstory"
          {...textActivity("backstory")}
          value={backstory}
          onChange={(event) => edit("backstory", event.target.value)}
          placeholder="Where did this Agent come from, and what drives them?"
          maxLength={AGENT_PROFILE_LIMITS.backstory}
          aria-describedby="agent-backstory-help"
          className="influence-field mt-4 min-h-36 w-full rounded-xl px-4 py-4 text-base leading-7"
        />
      </section>
    </>
  );
}
