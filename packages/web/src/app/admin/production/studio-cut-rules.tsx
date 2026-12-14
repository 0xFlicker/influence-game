"use client";
import {
  PRODUCTION_LABELS,
  SPEECH_LABELS,
  THINKING_LABELS,
  type ProductionChapterScope,
  type ProductionKindPolicy,
  type ProductionLabel,
  type ProductionMomentKind,
  type ProductionRecipe,
} from "@influence/engine/production-moments";
import { CloseIcon } from "@/components/studio/studio-icons";
import {
  chapterScopeKey,
  formatChapterScopeLabel,
  sanitizeRecipe,
  toggleRecipeChapterScope,
  toggleRecipeExcludeLabel,
} from "./studio-chapters";
import { StudioSelect } from "./studio-select";
import styles from "./workspace.module.css";

export const initialRecipe = (thinking: boolean): ProductionRecipe => ({
  mode: "recipe",
  thinking,
  base: "full",
  policies: {
    thinking: thinking ? { mode: "any", labels: ["smart", "fourth_wall"] } : { mode: "none" },
    speech: { mode: "all" },
  },
});

export function recipeSummary(recipe: ProductionRecipe): string {
  const summary = (["speech", "thinking"] as const)
    .filter((kind) => kind !== "thinking" || recipe.thinking)
    .map((kind) => {
      const policy = recipe.policies[kind];
      const content = kind === "speech" ? "speech" : "thinking";
      if (!policy) return `${recipe.base === "full" ? "Episode" : "No"} ${content}`;
      return policy.mode === "all"
        ? `All ${content}`
        : policy.mode === "none" || !policy.labels.length
          ? `No ${content}`
          : `${policy.labels.map((label) => PRODUCTION_LABELS[label]).join(" or ")} ${content}`;
    });
  summary.push(recipe.base === "full" ? "Normal gameplay" : "No default gameplay");
  for (const kind of ["opening", "result"] as const) {
    summary.push(
      `${recipe.policies[kind]?.mode === "all" || (!recipe.policies[kind] && recipe.base === "full") ? "With" : "Without"} ${kind}`,
    );
  }
  for (const [kind, policy] of Object.entries(recipe.policies)) {
    if (["speech", "thinking", "opening", "result"].includes(kind) || !policy) continue;
    summary.push(
      policy.mode === "all"
        ? `All ${kind}`
        : policy.mode === "none" || !policy.labels.length
          ? `No ${kind}`
          : `${policy.labels.map((label) => PRODUCTION_LABELS[label]).join(" or ")} ${kind}`,
    );
  }
  if (recipe.scopes?.length) {
    summary.push(`${recipe.scopes.length} ${recipe.scopes.length === 1 ? "chapter" : "chapters"} scoped`);
  }
  if (recipe.excludeLabels?.length) {
    summary.push(`Excluding ${recipe.excludeLabels.map((label) => PRODUCTION_LABELS[label]).join(", ")}`);
  }
  if (recipe.includeIds?.length) {
    summary.push(`+${recipe.includeIds.length} pinned`);
  }
  if (recipe.excludeIds?.length) {
    summary.push(`−${recipe.excludeIds.length} excluded`);
  }
  return summary.join(" · ");
}

const ALL_PRODUCTION_LABELS = Object.keys(PRODUCTION_LABELS) as ProductionLabel[];

/** Compositional and subtractive cut rule editor backed by the shared engine selector. */
export function StudioCutRules({
  recipe,
  onChange,
  kinds,
  availableScopes,
  onOpenDiaryCuration,
}: {
  recipe: ProductionRecipe;
  onChange: (next: ProductionRecipe) => void;
  kinds: readonly ProductionMomentKind[];
  availableScopes?: readonly { scope: ProductionChapterScope; label: string }[];
  onOpenDiaryCuration?: () => void;
}) {
  function policy(kind: ProductionMomentKind, next: ProductionKindPolicy | undefined) {
    const policies = { ...recipe.policies };
    if (next) policies[kind] = next;
    else delete policies[kind];
    onChange(sanitizeRecipe({ ...recipe, policies }));
  }

  const editorialKinds: readonly ("thinking" | "speech")[] = ["thinking", "speech"] as const;

  return (
    <div className={styles.cutRulesStack}>
      <p className={styles.dialogIntro}>
        Compose your cut from chapter scopes, content policies, label exclusions, and per-beat overrides. Per-beat exclusions always win.
      </p>

      {/* Chapter Scopes */}
      <fieldset className={styles.ruleGroup}>
        <legend>Chapter scope</legend>
        {recipe.scopes?.length ? (
          <div className={styles.chipRow}>
            {recipe.scopes.map((scope) => {
              const key = chapterScopeKey(scope);
              const label =
                availableScopes?.find((candidate) => chapterScopeKey(candidate.scope) === key)?.label ??
                formatChapterScopeLabel(scope);
              return (
                <span key={key} className={styles.scopeChip}>
                  <span>{label}</span>
                  <button
                    type="button"
                    className={styles.chipRemove}
                    aria-label={`Remove scope ${label}`}
                    onClick={() => onChange(toggleRecipeChapterScope(recipe, scope))}
                  >
                    <CloseIcon size={12} />
                  </button>
                </span>
              );
            })}
            <button
              type="button"
              className={styles.subtleButton}
              onClick={() => onChange(sanitizeRecipe({ ...recipe, scopes: undefined }))}
            >
              Clear scopes
            </button>
          </div>
        ) : (
          <p className={styles.ruleHint}>All chapters active. Scope to specific rounds, nights, days, or rooms from the Chapter Map.</p>
        )}
      </fieldset>

      {/* Editorial kind policies (Thinking, Speech) */}
      {editorialKinds.map((kind) => {
        const current = recipe.policies[kind];
        const mode = current?.mode ?? (recipe.base === "full" ? "all" : "none");
        const title = kind === "thinking" ? "Thinking" : "Speech";
        const kindLabels = kind === "thinking" ? THINKING_LABELS : SPEECH_LABELS;
        return (
          <fieldset key={kind} className={styles.ruleGroup}>
            <legend>{title}</legend>
            {kind === "thinking" && !recipe.thinking ? (
              <p className={styles.ruleHint}>
                Thinking is unavailable in Mystery. Switch to Omniscient to include private thoughts.
              </p>
            ) : (
              <>
                <StudioSelect
                  label={`${title} inclusion`}
                  value={mode}
                  onChange={(value) =>
                    policy(
                      kind,
                      value === "any" ? { mode: "any", labels: [] } : { mode: value as "all" | "none" },
                    )
                  }
                  options={[
                    { value: "all", label: "All" },
                    { value: "none", label: "None" },
                    { value: "any", label: "Matching labels" },
                  ]}
                />
                {current?.mode === "any" && (
                  <div className={styles.editorialLabels}>
                    {kindLabels.map((label) => (
                      <label key={label}>
                        <input
                          aria-label={`Keep ${kind} marked ${PRODUCTION_LABELS[label]}`}
                          type="checkbox"
                          checked={current.labels.includes(label)}
                          onChange={(event) =>
                            policy(kind, {
                              mode: "any",
                              labels: event.target.checked
                                ? [...current.labels, label]
                                : current.labels.filter((value) => value !== label),
                            })
                          }
                        />
                        {PRODUCTION_LABELS[label]}
                      </label>
                    ))}
                  </div>
                )}
              </>
            )}
          </fieldset>
        );
      })}

      {/* Subtractive Label Exclusions */}
      <fieldset className={styles.ruleGroup}>
        <legend>Exclude by label</legend>
        <p className={styles.ruleHint}>
          Strip beats tagged with these labels from the baseline rule (unless explicitly pinned).
        </p>
        <div className={styles.editorialLabels}>
          {ALL_PRODUCTION_LABELS.map((label) => (
            <label key={label}>
              <input
                aria-label={`Exclude beats marked ${PRODUCTION_LABELS[label]}`}
                type="checkbox"
                checked={(recipe.excludeLabels ?? []).includes(label)}
                onChange={() => onChange(toggleRecipeExcludeLabel(recipe, label))}
              />
              {PRODUCTION_LABELS[label]}
            </label>
          ))}
        </div>
      </fieldset>

      {/* Manual Beat Overrides */}
      {((recipe.includeIds?.length ?? 0) > 0 || (recipe.excludeIds?.length ?? 0) > 0) && (
        <fieldset className={styles.ruleGroup}>
          <legend>Per-beat overrides</legend>
          <div className={styles.overrideRow}>
            {(recipe.includeIds?.length ?? 0) > 0 && (
              <div className={styles.overrideStat}>
                <span className={styles.badgeIncluded}>+{recipe.includeIds!.length} pinned</span>
                <button
                  type="button"
                  className={styles.subtleButton}
                  onClick={() => onChange(sanitizeRecipe({ ...recipe, includeIds: undefined }))}
                >
                  Clear pinned
                </button>
              </div>
            )}
            {(recipe.excludeIds?.length ?? 0) > 0 && (
              <div className={styles.overrideStat}>
                <span className={styles.badgeExcluded}>−{recipe.excludeIds!.length} excluded</span>
                <button
                  type="button"
                  className={styles.subtleButton}
                  onClick={() => onChange(sanitizeRecipe({ ...recipe, excludeIds: undefined }))}
                >
                  Clear excluded
                </button>
              </div>
            )}
          </div>
        </fieldset>
      )}

      {/* Baseline & Framing */}
      <fieldset className={styles.ruleGroup}>
        <legend>Episode baseline</legend>
        <label className={styles.check}>
          <input
            aria-label="Include normal gameplay"
            type="checkbox"
            checked={recipe.base === "full"}
            onChange={(event) =>
              onChange(sanitizeRecipe({ ...recipe, base: event.target.checked ? "full" : "empty" }))
            }
          />
          Include normal gameplay
        </label>
        <p className={styles.ruleHint}>
          Includes normal scenes, actions, ballots, and outcomes. Per-type policies above override this baseline.
        </p>
        <div className={styles.checks}>
          {(["opening", "result"] as const).map((kind) => (
            <label key={kind} className={styles.check}>
              <input
                type="checkbox"
                aria-label={kind === "opening" ? "Add episode opening" : "Add game result"}
                disabled={!kinds.includes(kind)}
                checked={
                  recipe.policies[kind]?.mode === "all" ||
                  (!recipe.policies[kind] && recipe.base === "full")
                }
                onChange={(event) => policy(kind, { mode: event.target.checked ? "all" : "none" })}
              />
              {kind === "opening" ? "Add episode opening" : "Add game result"}
            </label>
          ))}
        </div>
      </fieldset>

      {onOpenDiaryCuration && (
        <fieldset className={styles.ruleGroup}>
          <legend>Diary Room highlights</legend>
          <p className={styles.ruleHint}>
            Published Diary Room Q&amp;A beats follow speech, scene, and chapter rules. Curate which exchanges are live in the Diary Room panel.
          </p>
          <div className={styles.actions}>
            <button type="button" onClick={onOpenDiaryCuration}>
              Open Diary Room curation
            </button>
          </div>
        </fieldset>
      )}

      <details className={styles.metadata}>
        <summary>Other game moments</summary>
        <div className={styles.settingsGrid}>
          {kinds
            .filter((kind) => !["thinking", "speech", "opening", "result"].includes(kind))
            .map((kind) => (
              <StudioSelect
                key={kind}
                label={`${kind[0]!.toUpperCase()}${kind.slice(1)} inclusion`}
                value={recipe.policies[kind]?.mode ?? "default"}
                onChange={(value) =>
                  policy(kind, value === "default" ? undefined : { mode: value as "all" | "none" })
                }
                options={[
                  { value: "default", label: recipe.base === "full" ? "Episode default" : "None by default" },
                  { value: "all", label: "All" },
                  { value: "none", label: "None" },
                ]}
              />
            ))}
        </div>
      </details>
    </div>
  );
}
