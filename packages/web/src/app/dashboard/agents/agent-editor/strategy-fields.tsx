import { AGENT_PROFILE_LIMITS } from "@influence/engine/agent-profile-contract";
import { defaultWerewolfStrategy } from "@influence/engine/werewolf/strategy";
import { GrowingTextarea } from "../growing-textarea";
import { StrategyDiff } from "../strategy-diff";
import type { StrategyComparison } from "./profile-model";
import type { EditorMode } from "./use-editor-mode";
import type { EditorProfile } from "./use-editor-profile";
import type { GenerationJobs } from "./use-generation-jobs";
import styles from "../agent-workspace.module.css";

export function StrategyFields({
  profile,
  textActivity,
  hidden,
  refine,
  strategyComparison,
  showLiveChanges,
}: {
  profile: EditorProfile;
  textActivity: GenerationJobs["textActivity"];
  hidden: boolean;
  refine: EditorMode["refine"];
  strategyComparison?: StrategyComparison;
  showLiveChanges: boolean;
}) {
  const {
    currentSnapshot: { personaKey, werewolfStrategyStyle, strategyStyle },
    edit,
    validationErrors,
    requiredStrategyChangeMissing,
  } = profile;
  const comparingWerewolf = strategyComparison?.field === "werewolfStrategyStyle";
  const showWerewolfComparison =
    showLiveChanges && Boolean(strategyComparison?.requireChange) && comparingWerewolf;
  const showStrategyComparison =
    showLiveChanges && Boolean(strategyComparison?.requireChange) && !comparingWerewolf;
  return (
    <>
      <section hidden={hidden} className="influence-panel rounded-2xl p-5 sm:p-6">
        <label
          htmlFor="agent-werewolfStrategyStyle"
          className="text-lg font-semibold text-text-primary"
        >
          Werewolf strategy
        </label>
        <button
          type="button"
          className={styles.refineLink}
          aria-label="Refine Werewolf strategy"
          onClick={() => refine("werewolfStrategyStyle")}
        >
          Refine
        </button>
        <p id="werewolf-strategy-help" className="mt-1 mb-4 text-sm leading-6 text-white/50">
          Use the same character in a different game. Describe how they investigate, bluff, build
          trust, and adapt to their secret role. Leave blank to use the Werewolf approach for their
          archetype. Your notes replace that default.
        </p>
        {showWerewolfComparison && strategyComparison && (
          <StrategyDiff
            baseline={strategyComparison.baseline}
            working={werewolfStrategyStyle}
            baselineLabel={strategyComparison.baselineLabel}
            className="mb-4"
          />
        )}
        <GrowingTextarea
          id="agent-werewolfStrategyStyle"
          {...textActivity("werewolfStrategyStyle")}
          value={werewolfStrategyStyle}
          onChange={(event) => edit("werewolfStrategyStyle", event.target.value)}
          maxLength={AGENT_PROFILE_LIMITS.strategyStyle}
          aria-describedby="werewolf-strategy-help"
          placeholder="Optional notes. Leave blank to use this archetype’s Werewolf default."
          className="influence-field min-h-40 w-full rounded-xl px-4 py-4 text-base leading-7"
        />
        <p
          aria-hidden={!validationErrors.werewolfStrategyStyle}
          className={styles.fieldError}
          role={validationErrors.werewolfStrategyStyle ? "alert" : undefined}
        >
          {validationErrors.werewolfStrategyStyle}
        </p>
        {showWerewolfComparison && strategyComparison?.requireChange && (
          <p className="mt-2 text-sm text-white/60" aria-live="polite">
            {requiredStrategyChangeMissing
              ? "Edit the suggestion to save your own Werewolf strategy."
              : "Your Werewolf strategy update is ready to save."}
          </p>
        )}
        {!werewolfStrategyStyle.trim() && (
          <details className="mt-3 text-sm text-white/60">
            <summary className="cursor-pointer">Preview archetype default</summary>
            <p className="mt-2 leading-6">{defaultWerewolfStrategy(personaKey)}</p>
            <button
              type="button"
              onClick={() => edit("werewolfStrategyStyle", defaultWerewolfStrategy(personaKey))}
              className="influence-button-secondary mt-3 min-h-11 rounded-lg px-4"
            >
              Customize this strategy
            </button>
          </details>
        )}
      </section>
      <section hidden={hidden} className="influence-panel rounded-2xl p-5 sm:p-6">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <label
              htmlFor="agent-strategyStyle"
              className="text-lg font-semibold tracking-tight text-text-primary"
            >
              Influence strategy
            </label>
            <button
              type="button"
              className={styles.refineLink}
              aria-label="Refine Influence strategy"
              onClick={() => refine("strategyStyle")}
            >
              Refine
            </button>
            <p id="agent-strategy-help" className="mt-1 max-w-2xl text-sm leading-6 text-white/50">
              How this Agent builds alliances, handles votes, protects itself, and changes course.
            </p>
          </div>
          <span className="shrink-0 font-mono text-xs tabular-nums text-white/40">
            {strategyStyle.length}/{AGENT_PROFILE_LIMITS.strategyStyle}
          </span>
        </div>
        <div
          className={
            showStrategyComparison ? "grid items-start gap-4 xl:grid-cols-2 xl:items-stretch" : ""
          }
        >
          {showStrategyComparison && strategyComparison && (
            <div className="order-2 min-w-0 xl:order-1 ph-no-capture" data-analytics-mask>
              <StrategyDiff
                baseline={strategyComparison.baseline}
                working={strategyStyle}
                baselineLabel={strategyComparison.baselineLabel}
                className="xl:h-[40rem] xl:overflow-hidden"
              />
            </div>
          )}
          <div className="order-1 xl:order-2">
            <GrowingTextarea
              id="agent-strategyStyle"
              {...textActivity("strategyStyle")}
              value={strategyStyle}
              onChange={(event) => edit("strategyStyle", event.target.value)}
              placeholder="Describe concrete priorities, alliance tactics, voting plans, fallback moves, and when to pivot."
              maxLength={AGENT_PROFILE_LIMITS.strategyStyle}
              aria-invalid={Boolean(validationErrors.strategyStyle)}
              aria-describedby={
                validationErrors.strategyStyle ? "agent-strategy-error" : "agent-strategy-help"
              }
              className={`influence-field min-h-56 w-full rounded-xl px-4 py-4 text-base leading-7 lg:min-h-80 ${showStrategyComparison ? "xl:!h-[40rem] xl:!overflow-y-auto xl:resize-none" : ""}`}
            />
            {!comparingWerewolf && strategyComparison?.requireChange && (
              <p className="mt-2 min-h-5 text-xs leading-5 text-white/45" aria-live="polite">
                {requiredStrategyChangeMissing
                  ? "Edit the suggestion to save a custom Strategy update."
                  : "Custom Strategy change ready to save."}
              </p>
            )}
            <p
              aria-hidden={!validationErrors.strategyStyle}
              id="agent-strategy-error"
              className={styles.fieldError}
            >
              {validationErrors.strategyStyle}
            </p>
          </div>
        </div>
      </section>
    </>
  );
}
