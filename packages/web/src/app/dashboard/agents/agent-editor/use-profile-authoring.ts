import { useEffect, useEffectEvent, type ComponentProps } from "react";
import { apiFetch, generatePersonality, type GeneratePersonalityParams } from "@/lib/api";
import {
  CHARACTER_FIELDS,
  characterEditFields,
  type CharacterEditCommand,
  type CharacterField,
} from "@influence/engine/agent-creation-assistant";
import type { AgentCreationChat } from "../agent-creation-chat";
import {
  agentEditRequestKey,
  findAgentDrafts,
  readEditorStorage,
  removeEditorStorage,
} from "../agent-editor-storage";
import type { EditorWorkspace } from "./use-editor-workspace";
import { editorTiming } from "./draft-model";
import type { EditorDraft } from "./use-editor-draft";
import type { EditorArtwork } from "./use-artwork";

export function useProfileAuthoring(
  { props: { initial, draftScope, profileRequest }, profile, session, jobs }: EditorWorkspace,
  draft: EditorDraft,
  { generateReference }: EditorArtwork,
) {
  const { profileRequestChecked, setAiError, setProfileRequestBlocked } = jobs;
  const {
    name,
    personaKey,
    gender,
    personality,
    backstory,
    strategyStyle,
    werewolfStrategyStyle,
    performanceInstructions,
    visualDesign,
    explicitAvatarUrl: avatarUrl,
    fullBodyReferenceUrl,
  } = profile.currentSnapshot;
  const isEditing = Boolean(initial);

  async function completeMissingDetails() {
    if (draft.draftRecovering || jobs.generationBusy || jobs.uploading || jobs.submitting) return;
    const fields = characterEditFields(profile.currentSnapshot, []);
    await handleGenerate({
      message:
        "Complete the missing details from this existing character. Infer missing gender and archetype from the character. Preserve all populated fields and existing images.",
      sections: fields,
    });
  }

  async function handleAdvancedSend(incomingMessage: string) {
    if (
      draft.draftRecovering ||
      jobs.generationBusy ||
      jobs.uploading ||
      jobs.submitting ||
      jobs.profileRequestBlocked
    )
      return;
    const message = incomingMessage.trim() || "Create a character using the selected ingredients.";
    const context = {
      name,
      personaKey: personaKey ?? "",
      gender,
      personality,
      backstory,
      strategyStyle,
      werewolfStrategyStyle,
      performanceInstructions,
      visualDesign: visualDesign ?? "",
      hasFullBody: Boolean(fullBodyReferenceUrl),
    };
    const visualOffer =
      !visualDesign?.trim() || !performanceInstructions.trim() || !fullBodyReferenceUrl
        ? "This character is missing visual presentation details or a full-body reference. Would you like me to update their visuals?"
        : null;
    const history = visualOffer ? [`assistant: ${visualOffer}`] : [];
    function respond(reply: string) {
      session.setConversation({
        stage: "review",
        messages: [
          { role: "user", text: message },
          { role: "assistant", text: reply },
        ],
        input: "",
        sections: [],
        ended: false,
      });
      session.setConversationKey((value) => value + 1);
    }
    const epoch = jobs.beginGeneration();
    jobs.setGeneratingFields([]);
    jobs.setProfileGenerating(true);
    setAiError(null);
    try {
      session.assertAccount();
      const command = await apiFetch<CharacterEditCommand>("/api/agent-profiles/edit-assistant", {
        method: "POST",
        body: JSON.stringify({ context, message, history }),
        signal: AbortSignal.timeout(editorTiming.assistantMs),
      });
      if (!jobs.isCurrentTurn(epoch)) return;
      if (command.tool === "clarify") {
        respond(command.message);
        return;
      }
      const fields = characterEditFields(context, command.fields);
      const images = command.generateImages;
      const success = await handleGenerate({
        message,
        sections: fields,
        images,
      });
      if (success) {
        const reply = images
          ? "I updated the visual presentation. Review the character images before saving."
          : !fullBodyReferenceUrl
            ? "I updated the requested fields. This character still needs a full-body reference. Would you like me to update their visuals?"
            : "I updated the requested fields. Your existing visuals are unchanged.";
        respond(reply);
      }
    } catch (error) {
      if (epoch === jobs.generationEpoch.current) setAiError(error);
    } finally {
      if (epoch === jobs.generationEpoch.current) {
        jobs.setProfileGenerating(false);
        jobs.setGenerationDeadline(null);
      }
    }
  }
  // Dispatch the tab’s pending request once, after draft recovery.
  const dispatchProfileRequest = useEffectEvent(handleAdvancedSend);
  useEffect(() => {
    if (
      !profileRequest ||
      profileRequestChecked.current ||
      !session.accountId ||
      !initial ||
      draft.draftRecovering ||
      draftScope !== `edit:${initial.id}`
    )
      return;
    const key = agentEditRequestKey(session.accountId, initial.id);
    const incoming = readEditorStorage(key);
    if (!incoming.ok) {
      profileRequestChecked.current = true;
      setAiError("request_unavailable");
      return;
    }
    if (!incoming.value) {
      profileRequestChecked.current = true;
      return;
    }
    const drafts = findAgentDrafts(session.accountId, initial.id);
    if (!drafts.ok) {
      profileRequestChecked.current = true;
      setAiError("draft_load_failed");
      return;
    }
    if (!draft.draftReady && !drafts.scopes.length) return;
    profileRequestChecked.current = true;
    if (drafts.scopes.length || draft.pendingRestore) {
      setProfileRequestBlocked(true);
      setAiError("draft_pending");
      return;
    }
    if (!removeEditorStorage(key)) {
      setProfileRequestBlocked(true);
      setAiError("request_unavailable");
      return;
    }
    void dispatchProfileRequest(incoming.value);
  }, [
    session.accountId,
    initial,
    draft.draftRecovering,
    draftScope,
    draft.draftReady,
    draft.pendingRestore,
    profileRequest,
    profileRequestChecked,
    setAiError,
    setProfileRequestBlocked,
  ]);

  async function handleGenerate(options: {
    message: string;
    sections?: CharacterField[];
    appearance?: boolean;
    images?: boolean;
    imageOperation?: "create" | "edit";
  }) {
    const withImages = options.appearance || options.images;
    if (draft.draftRecovering) return false;
    if (withImages && jobs.imageGenerationBlocked) {
      jobs.generations.refresh();
      return false;
    }
    const request = options.message;
    if (session.anonymous) {
      if (withImages) {
        const visualNote = request.trim();
        session.rememberVisualReveal(
          { creationTraitIds: session.creationTraitIds, visualNote },
          visualNote ? null : visualDesign?.trim() || null,
        );
      }
      draft.requestAccount();
      return false;
    }
    if (session.accountChanged()) {
      setAiError("account_changed");
      return false;
    }
    if (!request.trim() && (isEditing || session.creationTraitIds.length === 0)) {
      setAiError("assistant_input");
      return;
    }
    if (withImages && jobs.hasPendingReferenceRequest()) {
      setAiError("image_pending");
      return;
    }
    const epoch = jobs.beginGeneration();
    const selectedFields = options.appearance ? ["visualDesign" as const] : options.sections;
    jobs.setGeneratingFields(
      selectedFields?.length
        ? characterEditFields(profile.currentSnapshot, selectedFields)
        : [...CHARACTER_FIELDS],
    );
    jobs.setProfileGenerating(true);
    setAiError(null);
    jobs.setSaveError(null);
    try {
      const params: GeneratePersonalityParams = {
        selectedFields,
        changeRequest: options.appearance
          ? `Update visualDesign using this appearance request. Preserve the character's identity. ${request}`
          : request,
        allowPersonaChange:
          !options.appearance &&
          (!options.sections?.length || options.sections.includes("personaKey")),
        ...(isEditing ? {} : { creationTraitIds: session.creationTraitIds }),
      };
      if (
        name.trim() ||
        backstory.trim() ||
        personality.trim() ||
        strategyStyle.trim() ||
        werewolfStrategyStyle.trim() ||
        performanceInstructions.trim() ||
        visualDesign?.trim() ||
        avatarUrl ||
        fullBodyReferenceUrl
      ) {
        params.existingProfile = {
          name: name.trim() || undefined,
          backstory: backstory.trim() || undefined,
          personality: personality.trim() || undefined,
          strategyStyle,
          werewolfStrategyStyle,
          personaKey: personaKey ?? undefined,
          gender: gender || undefined,
          performanceInstructions,
          visualDesign: visualDesign ?? "",
          ...(withImages
            ? {
                avatarUrl: avatarUrl ?? null,
                fullBodyReferenceUrl,
              }
            : {}),
        };
      } else {
        if (!profile.allowAIChoose) params.archetype = personaKey ?? "strategic";
        params.gender = gender || undefined;
      }
      const result = await generatePersonality(params);
      if (!jobs.isCurrentTurn(epoch)) return;
      jobs.setGenerationDeadline(null);
      const editedFields = selectedFields?.length
        ? characterEditFields(params.existingProfile ?? {}, selectedFields)
        : [...CHARACTER_FIELDS];
      profile.applyGeneratedCharacter(result, editedFields);
      profile.setValidationErrors((current) => {
        const remaining = { ...current };
        for (const field of editedFields) delete remaining[field];
        return remaining;
      });
      jobs.setProfileGenerating(false);
      if (withImages) {
        const updated = profile.latestSnapshotRef.current;
        const success = await generateReference(
          {
            name: updated.name,
            personaKey: updated.personaKey ?? "strategic",
            performanceInstructions: updated.performanceInstructions,
            visualDesign: result.visualDesign,
          },
          options.imageOperation,
        );
        if (!success) return false;
      }
      return jobs.isCurrentTurn(epoch);
    } catch (error) {
      if (epoch !== jobs.generationEpoch.current) return;
      jobs.setGenerationDeadline(null);
      jobs.setUnfinishedReplacement(true);
      setAiError(error);
      return false;
    } finally {
      if (epoch === jobs.generationEpoch.current) jobs.setProfileGenerating(false);
    }
  }

  const onAppearance: ComponentProps<typeof AgentCreationChat>["onAppearance"] = async (
    message,
    operation,
    precomputedVisualDesign,
  ) => {
    const epoch = jobs.generationEpoch.current;
    if (!jobs.isCurrentTurn(epoch)) return false;
    if (!precomputedVisualDesign?.trim()) {
      // handleGenerate starts its own epoch and validates it before returning.
      return Boolean(
        await handleGenerate({ message, appearance: true, imageOperation: operation }),
      );
    }
    if (jobs.imageGenerationBlocked) {
      jobs.generations.refresh();
      return false;
    }
    if (jobs.hasPendingReferenceRequest()) {
      setAiError("image_pending");
      return false;
    }
    const finalDesign = precomputedVisualDesign.trim();
    profile.update({ visualDesign: finalDesign });
    const latest = profile.latestSnapshotRef.current;
    await generateReference(
      {
        name: latest.name.trim() || "Contestant",
        personaKey: latest.personaKey ?? "",
        performanceInstructions: latest.performanceInstructions,
        visualDesign: finalDesign,
      },
      operation,
    );
    return jobs.isCurrentTurn(epoch);
  };
  return { completeMissingDetails, onAppearance };
}
