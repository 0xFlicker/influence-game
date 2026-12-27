import { useCallback, useMemo, useRef, useState } from "react";
import type { CharacterField } from "@influence/engine/agent-creation-assistant";
import type { ModelPreferenceSelectionMeta } from "@/components/model-preference-picker";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import type { GeneratePersonalityResult } from "@/lib/api";
import {
  initialValues,
  sameSnapshot,
  needsHeadConfirmation,
  validateProfile,
  imageFields,
  profileFields,
  type AgentFormProps,
  type DraftConflict,
  type EditorValues,
  type EditorSnapshot,
} from "./profile-model";

export type EditorProfile = ReturnType<typeof useEditorProfile>;

export function useEditorProfile({ initial, strategyComparison }: AgentFormProps) {
  // The review page can create a new comparison object on every render.
  // Only the proposal and its target field can change the recovery baseline.
  const field = strategyComparison?.field;
  const initialWorking = strategyComparison?.initialWorking;
  const initialSnapshot = useMemo(
    () =>
      initialValues(initial, initialWorking === undefined ? undefined : { field, initialWorking }),
    [initial, field, initialWorking],
  );
  const [currentSnapshot, setCurrentSnapshot] = useState(initialSnapshot);
  const latestSnapshotRef = useRef(currentSnapshot);
  const [validationErrors, setValidationErrors] = useState<Partial<Record<CharacterField, string>>>(
    {},
  );
  const [allowAIChoose, setAllowAIChoose] = useState(!initial?.personaKey);
  const [authorization, setAuthorization] = useState<ModelPreferenceSelectionMeta | null>();
  const modelAuthorizationTouched = authorization !== undefined;

  // A turn can change the character and request an image before React re-renders.
  // Both readers must see the same immutable snapshot.
  const update = useCallback((patch: Partial<EditorValues>) => {
    latestSnapshotRef.current = { ...latestSnapshotRef.current, ...patch };
    setCurrentSnapshot(latestSnapshotRef.current);
  }, []);

  const restore = useCallback((snapshot: EditorSnapshot) => {
    latestSnapshotRef.current = {
      ...snapshot,
      voiceId: snapshot.voiceId ?? null,
      modelPreference: snapshot.modelPreference ?? "default",
      portraitCrop: snapshot.portraitCrop ?? null,
      headPosition: snapshot.headPosition ?? null,
      headSuggestion: snapshot.headSuggestion ?? null,
      visualDesign: snapshot.visualDesign ?? null,
    };
    setCurrentSnapshot(latestSnapshotRef.current);
    setAuthorization(undefined);
  }, []);

  function undo(field: DraftConflict) {
    if (field === "images") {
      const patch: Partial<EditorValues> = {};
      for (const key of imageFields) Object.assign(patch, { [key]: initialSnapshot[key] });
      update(patch);
    } else {
      update({ [field]: initialSnapshot[field] });
      if (field === "modelPreference") setAuthorization(undefined);
    }
  }

  function selectModel(modelPreference: ModelPreference, meta?: ModelPreferenceSelectionMeta) {
    update({ modelPreference });
    // Selecting an already-chosen model can explicitly reauthorize its current price.
    setAuthorization(meta ?? null);
  }

  function edit<K extends CharacterField>(field: K, value: EditorValues[K]) {
    update({ [field]: value });
    setValidationErrors((errors) => (errors[field] ? { ...errors, [field]: "" } : errors));
  }

  function applyGeneratedCharacter(result: GeneratePersonalityResult, fields?: CharacterField[]) {
    const changes = {
      name: result.name,
      backstory: result.backstory ?? "",
      personality: result.personality,
      strategyStyle: result.strategyStyle ?? "",
      werewolfStrategyStyle: result.werewolfStrategyStyle ?? "",
      personaKey: result.personaKey,
      gender: result.gender,
      performanceInstructions: result.performanceInstructions,
      visualDesign:
        fields || result.visualDesign?.trim()
          ? result.visualDesign
          : (latestSnapshotRef.current.visualDesign ?? ""),
    } satisfies Pick<EditorValues, CharacterField>;
    if (fields) {
      const patch: Partial<EditorValues> = {};
      for (const key of fields) Object.assign(patch, { [key]: changes[key] });
      update(patch);
    } else update(changes);
    setAllowAIChoose(false);
  }

  const errors = validateProfile(currentSnapshot, strategyComparison);
  const missingRequired = (["name", "personality", "gender"] as const).filter(
    (field) => errors[field],
  );
  const requiredStrategyChangeMissing = Boolean(
    errors.strategyStyle || errors.werewolfStrategyStyle,
  );
  const hasProfileChanges =
    modelAuthorizationTouched ||
    profileFields.some(
      (field) => JSON.stringify(currentSnapshot[field]) !== JSON.stringify(initialSnapshot[field]),
    );
  const isEditing = Boolean(initial);
  return {
    initialSnapshot,
    currentSnapshot,
    latestSnapshotRef,
    update,
    restore,
    undo,
    edit,
    selectModel,
    modelAuthorizationTouched,
    acceptedMaxFrontierAnchor: authorization?.acceptedMaxFrontierAnchor,
    applyGeneratedCharacter,
    allowAIChoose,
    setAllowAIChoose,
    validationErrors,
    setValidationErrors,
    errors,
    missingRequired,
    requiredStrategyChangeMissing,
    hasProfileChanges,
    artworkOnly: isEditing && !hasProfileChanges,
    dirty: !sameSnapshot(currentSnapshot, initialSnapshot) || modelAuthorizationTouched,
    headConfirmationRequired: needsHeadConfirmation(currentSnapshot, initialSnapshot, isEditing),
  };
}
