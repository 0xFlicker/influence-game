import { useState } from "react";
import { captureProductEvent } from "@/lib/product-analytics";
import type { CharacterSection } from "../agent-creation-chat";
import type { AgentFormProps, AdvancedSection } from "./profile-model";
import type { EditorSession } from "./use-editor-session";

export type EditorMode = ReturnType<typeof useEditorMode>;

export function useEditorMode(
  { initial, guided: initialGuided = false, entryArtwork, onAssistant, onAdvanced }: AgentFormProps,
  { setRevealStageOpen }: EditorSession,
  dirty: boolean,
) {
  const isEditing = Boolean(initial);
  const [guided, setGuided] = useState(initialGuided);
  const [editProfile, setEditProfile] = useState(false);
  const focusedEntry = Boolean(entryArtwork && !editProfile);
  const [activityOpen, setActivityOpen] = useState(false);
  const [advancedSection, setAdvancedSection] = useState<AdvancedSection>("character");
  const [guidedScope, setGuidedScope] = useState<{ section: CharacterSection } | undefined>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [portraitEditor, setPortraitEditor] = useState<{
    sourceUrl: string;
    continueToSubmission?: boolean;
    submitDirectlyOnApply?: boolean;
  } | null>(null);
  function openPortrait(sourceUrl: string | null | undefined) {
    if (sourceUrl) setPortraitEditor({ sourceUrl });
  }
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  if (reviewOpen && !dirty) setReviewOpen(false);
  function openReview() {
    captureProductEvent("agent_editor_review_opened", { editing: isEditing });
    setReviewOpen(true);
  }
  function focusField(field: CharacterSection) {
    setRevealStageOpen(false);
    setGuided(false);
    setReviewOpen(false);
    setActivityOpen(false);
    setAdvancedSection(
      field === "strategyStyle" || field === "werewolfStrategyStyle" ? "strategy" : "character",
    );
    const id = field === "gender" ? "agent-gender-male" : `agent-${field}`;
    window.requestAnimationFrame(() => {
      const field = document.getElementById(id);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: "center" });
    });
  }

  function refine(section: CharacterSection) {
    setGuidedScope({ section });
    setGuided(true);
    onAssistant?.();
  }
  function switchMode(next: "guided" | "advanced") {
    captureProductEvent("agent_editor_mode_changed", { mode: next });
    setGuided(next === "guided");
    if (next === "guided") onAssistant?.();
    else onAdvanced?.();
  }
  return {
    guided,
    setGuided,
    initialGuided,
    focusedEntry,
    setEditProfile,
    isEditing,
    activityOpen,
    setActivityOpen,
    advancedSection,
    setAdvancedSection,
    guidedScope,
    reviewOpen,
    setReviewOpen,
    openReview,
    confirmDiscard,
    setConfirmDiscard,
    portraitEditor,
    setPortraitEditor,
    openPortrait,
    focusField,
    refine,
    switchMode,
  };
}
