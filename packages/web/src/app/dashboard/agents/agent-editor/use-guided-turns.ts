import { useEffect, useState, type ComponentProps } from "react";
import { CHARACTER_FIELDS } from "@influence/engine/agent-creation-assistant";
import {
  ApiError,
  getAnonymousCharacterUsage,
  generateAnonymousCharacter,
  runAgentCreationTurn,
} from "@/lib/api";
import type { AgentCreationChat, CreationTurnOutcome } from "../agent-creation-chat";
import type { EditorProfile } from "./use-editor-profile";
import type { EditorSession } from "./use-editor-session";
import type { GenerationJobs } from "./use-generation-jobs";
import type { EditorDraft } from "./use-editor-draft";

type ChatProps = ComponentProps<typeof AgentCreationChat>;
const staleTurn: CreationTurnOutcome = {
  action: "clarify",
  reply: "",
  hasCharacter: false,
  stale: true,
};

export function useGuidedTurns(
  { applyGeneratedCharacter }: EditorProfile,
  { anonymous, authReady, creationTraitIds, assertAccount }: EditorSession,
  {
    generationEpoch,
    setGeneratingFields,
    setProfileGenerating,
    isCurrentTurn,
    formMountedRef,
    hasPendingReferenceRequest,
    imageGenerationBlocked,
  }: GenerationJobs,
  { requestAccount }: EditorDraft,
) {
  const [anonymousUsed, setAnonymousUsed] = useState(false);
  const [anonymousRemaining, setAnonymousRemaining] = useState(3);
  const [humanSessionValid, setHumanSessionValid] = useState(false);
  const [anonymousUsageReady, setAnonymousUsageReady] = useState(!anonymous);
  useEffect(() => {
    if (!anonymous) {
      setAnonymousUsageReady(true);
      return;
    }
    if (!authReady) return;
    // Cancel the request itself so a stale response cannot replace the current visitor cookie.
    const controller = new AbortController();
    setAnonymousUsageReady(false);
    getAnonymousCharacterUsage(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setAnonymousUsed(result.used);
        setAnonymousRemaining(result.remaining ?? (result.used ? 0 : 3));
        setHumanSessionValid(Boolean(result.humanSessionValid));
        setAnonymousUsageReady(true);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        console.error("[creator] Could not read preview allowance", error);
        // Admission is always checked by the POST, even if this status read fails.
        setAnonymousUsageReady(true);
      });
    return () => controller.abort();
  }, [anonymous, authReady]);

  const onAnonymousMessage: NonNullable<ChatProps["onAnonymousMessage"]> = async (
    message,
    turnstileToken,
    context,
  ) => {
    const epoch = ++generationEpoch.current;
    setGeneratingFields(context?.sections?.length ? [...context.sections] : [...CHARACTER_FIELDS]);
    setProfileGenerating(true);
    try {
      const hasExistingDraft = Boolean(
        context?.draft?.personality?.trim() ||
        context?.draft?.backstory?.trim() ||
        context?.draft?.name?.trim(),
      );
      const turn = await generateAnonymousCharacter(message, creationTraitIds, {
        turnstileToken,
        stage: "soul",
        ...(context?.history?.length ? { history: context.history } : {}),
        ...(hasExistingDraft && context?.draft ? { draft: context.draft } : {}),
        ...(context?.sections?.length ? { sections: context.sections } : {}),
        ...(context?.continuationToken ? { continuationToken: context.continuationToken } : {}),
      });
      if (!isCurrentTurn(epoch)) return staleTurn;
      setHumanSessionValid(true);
      if (turn.usage) {
        setAnonymousUsed(turn.usage.used);
        setAnonymousRemaining(turn.usage.remaining);
      } else {
        setAnonymousRemaining((current) => {
          const next = Math.max(0, current - 1);
          if (next === 0) setAnonymousUsed(true);
          return next;
        });
      }
      if (turn.profile) applyGeneratedCharacter(turn.profile);
      return {
        action: turn.action,
        reply: turn.reply,
        hasCharacter: Boolean(turn.profile),
        visualDesign: turn.profile?.visualDesign,
        continuationToken: turn.continuationToken,
      };
    } catch (error) {
      if (!isCurrentTurn(epoch)) return staleTurn;
      if (error instanceof ApiError && error.code === "anonymous_signup_required") {
        setAnonymousUsed(true);
        setAnonymousRemaining(0);
        requestAccount({
          text: message,
          creationTraitIds: [...creationTraitIds],
          sections: [...(context?.sections ?? [])],
        });
      }
      if (
        error instanceof ApiError &&
        (error.code === "human_verification_required" ||
          error.code === "human_verification_unavailable")
      ) {
        setHumanSessionValid(false);
      }
      throw error;
    } finally {
      if (formMountedRef.current && epoch === generationEpoch.current) {
        setProfileGenerating(false);
      }
    }
  };

  const onCreationTurn: NonNullable<ChatProps["onCreationTurn"]> = async (input) => {
    assertAccount();
    const epoch = ++generationEpoch.current;
    setGeneratingFields(input.sections.length ? [...input.sections] : [...CHARACTER_FIELDS]);
    setProfileGenerating(true);
    try {
      const hasExistingDraft = Boolean(
        input.draft.personality.trim() || input.draft.backstory.trim() || input.draft.name.trim(),
      );
      const turn = await runAgentCreationTurn({
        message: input.message,
        creationTraitIds: input.creationTraitIds,
        ...(input.history.length ? { history: input.history } : {}),
        ...(hasExistingDraft ? { draft: input.draft } : {}),
        ...(input.sections.length ? { sections: input.sections } : {}),
        hasImage: input.hasImage,
        editing: input.editing,
        ...(input.continuationToken ? { continuationToken: input.continuationToken } : {}),
      });
      if (!isCurrentTurn(epoch)) return staleTurn;
      const isVisualAction = turn.action === "bring_to_life" || turn.action === "revise_image";
      if (
        turn.profile &&
        !(isVisualAction && (imageGenerationBlocked || hasPendingReferenceRequest()))
      ) {
        applyGeneratedCharacter(turn.profile);
      }
      return {
        action: turn.action,
        reply: turn.reply,
        hasCharacter: Boolean(turn.profile),
        visualDesign: turn.profile?.visualDesign,
        continuationToken: turn.continuationToken,
      };
    } catch (error) {
      if (!isCurrentTurn(epoch)) return staleTurn;
      throw error;
    } finally {
      if (formMountedRef.current && epoch === generationEpoch.current) {
        setProfileGenerating(false);
      }
    }
  };
  return {
    anonymousUsed,
    anonymousRemaining,
    humanSessionValid,
    anonymousUsageReady,
    onAnonymousMessage,
    onCreationTurn,
  };
}
