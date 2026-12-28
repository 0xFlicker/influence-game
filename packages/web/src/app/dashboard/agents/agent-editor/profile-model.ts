import type { CharacterField } from "@influence/engine/agent-creation-assistant";
import { portraitHeadRectangle } from "@influence/engine/character-portrait";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import type {
  AgentGender,
  AgentProfileWriteParams,
  CharacterImageDraft,
  PersonaKey,
  SavedAgent,
} from "@/lib/api";

export interface StrategyComparison {
  field?: "strategyStyle" | "werewolfStrategyStyle";
  baseline: string;
  initialWorking: string;
  baselineLabel: string;
  requireChange?: boolean;
}

export interface AgentSubmissionContext {
  creationRequestId: string;
  /** Recheck the editor owner after an awaited lookup, before dispatching the next mutation. */
  assertAccount: () => void;
}

export interface AgentFormProps {
  publicPreview?: boolean;
  guided?: boolean;
  onAdvanced?: () => void;
  onAssistant?: () => void;
  initial?: SavedAgent;
  profileRequest?: boolean;
  strategyComparison?: StrategyComparison;
  showLiveChanges?: boolean;
  draftScope: string;
  onSubmit: (
    params: AgentProfileWriteParams,
    context: AgentSubmissionContext,
  ) => Promise<SavedAgent | void>;
  imageRequest?: string;
  ideaRequest?: string;
  onCancel: () => void;
  submitLabel?: string;
  entryArtwork?: { target: string; destination: "lobby" | "season" | "agents" };
}

export interface EditorSnapshot {
  voiceId?: string | null;
  modelPreference?: ModelPreference;
  visualDesign?: string | null;
  portraitCrop?: SavedAgent["portraitCrop"];
  headPosition?: SavedAgent["headPosition"];
  headSuggestion?: SavedAgent["headPosition"];
  name: string;
  backstory: string;
  personality: string;
  strategyStyle: string;
  werewolfStrategyStyle: string;
  performanceInstructions: string;
  fullBodyReferenceUrl: string | null;
  personaKey: PersonaKey | null;
  gender: AgentGender | "";
  explicitAvatarUrl?: string;
}

/** Optional stored preferences are always concrete while editing. */
export interface EditorValues extends EditorSnapshot {
  modelPreference: ModelPreference;
  voiceId: string | null;
}

export const advancedSections = ["character", "strategy", "appearance"] as const;
export type AdvancedSection = (typeof advancedSections)[number];

export const reviewLabels = {
  name: "Name",
  gender: "Gender",
  personaKey: "Archetype",
  personality: "Personality",
  backstory: "Backstory",
  strategyStyle: "Influence strategy",
  werewolfStrategyStyle: "Werewolf strategy",
  visualDesign: "Appearance",
  performanceInstructions: "Performance",
} satisfies Record<CharacterField, string>;
export const reviewFields = Object.keys(reviewLabels) as CharacterField[];
export const profileFields = [...reviewFields, "modelPreference", "voiceId"] as const;
export const imageFields = [
  "fullBodyReferenceUrl",
  "explicitAvatarUrl",
  "portraitCrop",
  "headPosition",
  "headSuggestion",
] as const;
export type DraftConflict = (typeof profileFields)[number] | "images";

export function initialValues(
  initial?: SavedAgent,
  strategyComparison?: Pick<StrategyComparison, "field" | "initialWorking">,
): EditorValues {
  const comparingWerewolf = strategyComparison?.field === "werewolfStrategyStyle";
  const initialStrategy =
    (!comparingWerewolf ? strategyComparison?.initialWorking : undefined) ??
    initial?.strategyStyle ??
    "";
  const initialWerewolfStrategy =
    (comparingWerewolf ? strategyComparison?.initialWorking : undefined) ??
    initial?.werewolfStrategyStyle ??
    "";
  const initialPersona = initial ? initial.personaKey : "strategic";
  return {
    voiceId: initial?.ownerContent?.voiceId ?? initial?.voiceId ?? null,
    modelPreference: initial?.modelPreference ?? "default",
    visualDesign: initial?.visualDesign ?? null,
    portraitCrop: initial?.portraitCrop ?? null,
    headPosition: initial?.headPosition ?? null,
    headSuggestion: null,
    name: initial?.name ?? "",
    backstory: initial?.backstory ?? "",
    personality: initial?.personality ?? "",
    strategyStyle: initialStrategy,
    werewolfStrategyStyle: initialWerewolfStrategy,
    performanceInstructions: initial?.performanceInstructions ?? "",
    fullBodyReferenceUrl: initial?.fullBodyReferenceUrl ?? null,
    personaKey: initialPersona,
    gender: initial?.gender ?? "",
    explicitAvatarUrl: initial?.avatarUrl ?? undefined,
  };
}

export function validateProfile(current: EditorSnapshot, comparison?: StrategyComparison) {
  const errors: Partial<Record<CharacterField, string>> = {};
  if (!current.name.trim()) errors.name = "Agent name is required.";
  if (!current.personality.trim()) errors.personality = "Personality is required.";
  if (!current.gender) errors.gender = "Select a gender for this Agent.";
  if (comparison?.requireChange) {
    const field = comparison.field ?? "strategyStyle";
    const value = current[field].trim();
    if (value === comparison.initialWorking.trim() || value === comparison.baseline.trim()) {
      errors[field] = "Edit the suggested strategy before saving this custom update.";
    }
  }
  return errors;
}

export function hasSuggestedPortrait(
  candidate: CharacterImageDraft | null | undefined,
): candidate is CharacterImageDraft {
  return Boolean(
    candidate?.avatarUrl &&
    candidate.headSuggestion?.sourceUrl === candidate.fullBodyReferenceUrl &&
    candidate.portraitCrop?.sourceUrl === candidate.fullBodyReferenceUrl &&
    portraitHeadRectangle(candidate.headSuggestion, candidate.portraitCrop),
  );
}

export function selectArtwork(
  result: CharacterImageDraft,
  current: EditorSnapshot,
  useSuggested: boolean,
): EditorSnapshot {
  return {
    ...current,
    fullBodyReferenceUrl: result.fullBodyReferenceUrl,
    headPosition: useSuggested ? (result.headSuggestion ?? null) : null,
    headSuggestion: result.headSuggestion ?? null,
    explicitAvatarUrl:
      result.avatarUrl ?? (useSuggested ? result.fullBodyReferenceUrl : current.explicitAvatarUrl),
    portraitCrop: result.portraitCrop ?? null,
  };
}

export function needsHeadConfirmation(
  current: EditorSnapshot,
  initialSnapshot: EditorSnapshot,
  isEditing: boolean,
) {
  const { fullBodyReferenceUrl, portraitCrop, explicitAvatarUrl, headPosition, headSuggestion } =
    current;
  const missingFullBodyPortraitCrop = Boolean(
    fullBodyReferenceUrl &&
    (!portraitCrop || portraitCrop.sourceUrl !== fullBodyReferenceUrl) &&
    (!explicitAvatarUrl || explicitAvatarUrl === fullBodyReferenceUrl),
  );
  return Boolean(
    fullBodyReferenceUrl &&
    (!headPosition || headPosition.sourceUrl !== fullBodyReferenceUrl) &&
    (isEditing
      ? fullBodyReferenceUrl !== initialSnapshot.fullBodyReferenceUrl ||
        initialSnapshot.headPosition ||
        headSuggestion ||
        missingFullBodyPortraitCrop
      : true),
  );
}

export function imagesChanged(current: EditorSnapshot, initial: EditorSnapshot) {
  return imageFields.some(
    (field) => JSON.stringify(current[field]) !== JSON.stringify(initial[field]),
  );
}

export function sameSnapshot(left: EditorSnapshot, right: EditorSnapshot): boolean {
  return (
    (left.voiceId ?? null) === (right.voiceId ?? null) &&
    JSON.stringify(left.modelPreference ?? "default") ===
      JSON.stringify(right.modelPreference ?? "default") &&
    left.name === right.name &&
    (left.visualDesign ?? null) === (right.visualDesign ?? null) &&
    JSON.stringify(left.headPosition ?? null) === JSON.stringify(right.headPosition ?? null) &&
    JSON.stringify(left.headSuggestion ?? null) === JSON.stringify(right.headSuggestion ?? null) &&
    JSON.stringify(left.portraitCrop ?? null) === JSON.stringify(right.portraitCrop ?? null) &&
    left.backstory === right.backstory &&
    left.personality === right.personality &&
    left.strategyStyle === right.strategyStyle &&
    left.werewolfStrategyStyle === right.werewolfStrategyStyle &&
    left.performanceInstructions === right.performanceInstructions &&
    left.fullBodyReferenceUrl === right.fullBodyReferenceUrl &&
    left.personaKey === right.personaKey &&
    left.gender === right.gender &&
    left.explicitAvatarUrl === right.explicitAvatarUrl
  );
}
