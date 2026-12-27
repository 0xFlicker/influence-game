import { useEffect, useEffectEvent } from "react";
import { generateAnonymousVisualDesign } from "@/lib/api";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import type { CharacterSection } from "../agent-creation-chat";
import {
  clearPendingPostAuthAction,
  readPendingPostAuthAction,
  writePendingPostAuthAction,
} from "../agent-editor-storage";
import type { EditorWorkspace } from "./use-editor-workspace";
import { createRequestId } from "./draft-model";
import type { EditorDraft } from "./use-editor-draft";
import type { EditorArtwork } from "./use-artwork";

/** Prepare the visual brief once. Signup may unmount the editor before it completes. */
export function useVisualReveal(
  { props: { draftScope, initial }, profile, session, jobs }: EditorWorkspace,
  draft: EditorDraft,
  { generateReference }: EditorArtwork,
) {
  const { generationEpoch: generationEpochRef } = jobs;
  const {
    pendingVisualInputsRef,
    pendingVisualPrepassRef,
    preservePendingCreationRef,
    pendingChatSendAfterAuthRef,
  } = session;
  const isEditing = Boolean(initial);
  function runVisualDesignPrepass(
    input: {
      creationTraitIds: AgentCreationTraitId[];
      visualNote: string;
    },
    epoch: number,
  ): Promise<{ ok: true; visualDesign: string } | { ok: false; cause: unknown; stale?: boolean }> {
    const {
      name,
      gender,
      personaKey,
      personality,
      backstory,
      performanceInstructions,
      visualDesign,
    } = profile.latestSnapshotRef.current;
    session.setVisualPrepassStatus("running");
    session.setVisualPrepassError(null);
    return generateAnonymousVisualDesign({
      name: name.trim() || "Contestant",
      gender: gender || "non-binary",
      personaKey: personaKey || "diplomat",
      personality: personality.trim() || backstory.trim() || "A sharp House contestant.",
      backstory: backstory.trim(),
      ...(performanceInstructions.trim()
        ? { performanceInstructions: performanceInstructions.trim() }
        : {}),
      ...(visualDesign?.trim() ? { existingVisualDesign: visualDesign.trim() } : {}),
      creationTraitIds: input.creationTraitIds,
      ...(input.visualNote.trim() ? { visualNote: input.visualNote.trim() } : {}),
    })
      .then((res) => {
        if (!jobs.isCurrentTurn(epoch)) return { ok: false as const, cause: null, stale: true };
        profile.update({ visualDesign: res.visualDesign });
        session.setVisualPrepassStatus("ready");
        return { ok: true as const, visualDesign: res.visualDesign };
      })
      .catch((cause: unknown) => {
        if (!jobs.isCurrentTurn(epoch)) return { ok: false as const, cause: null, stale: true };
        session.setVisualPrepassStatus("error");
        session.setVisualPrepassError(
          cause instanceof Error && cause.message
            ? cause.message
            : "Could not prepare visual brief yet.",
        );
        return { ok: false as const, cause };
      });
  }

  async function startReveal(design: string) {
    pendingVisualInputsRef.current = null;
    profile.update({ visualDesign: design });
    session.setCreationTraitIds([]);
    if (jobs.imageGenerationBlocked) {
      session.setRevealStageOpen(false);
      jobs.generations.refresh();
      return false;
    }
    if (!isEditing) session.setRevealStageOpen(true);
    const latest = profile.latestSnapshotRef.current;
    await generateReference(
      {
        name: latest.name.trim() || "Contestant",
        personaKey: latest.personaKey ?? "",
        performanceInstructions: latest.performanceInstructions,
        visualDesign: design,
      },
      "create",
    );
    return true;
  }

  async function handlePrepareVisualReveal(input: {
    creationTraitIds: AgentCreationTraitId[];
    visualNote: string;
    precomputedVisualDesign?: string;
  }): Promise<boolean> {
    if (!jobs.isCurrentTurn(generationEpochRef.current)) return false;
    const epoch = ++generationEpochRef.current;
    const savedInput = {
      creationTraitIds: [...input.creationTraitIds],
      visualNote: input.visualNote,
    };
    const precomputed = input.precomputedVisualDesign?.trim() ?? "";

    if (precomputed) {
      pendingVisualInputsRef.current = null;
      profile.update({ visualDesign: precomputed });
      session.setVisualPrepassStatus("ready");
      session.setVisualPrepassError(null);
      pendingVisualPrepassRef.current = Promise.resolve(precomputed);

      if (session.anonymous) {
        void draft.saveLocalDraft();
        session.rememberVisualReveal(savedInput, precomputed);
        session.setOnboardingSignupOpen(true);
        return true;
      }

      if (jobs.imageGenerationBlocked) {
        jobs.generations.refresh();
        return false;
      }
      if (jobs.hasPendingReferenceRequest()) {
        jobs.setAiError("image_pending");
        throw new Error("An image request is already in progress for this draft.");
      }
      return (await startReveal(precomputed)) && jobs.isCurrentTurn(epoch);
    }
    pendingVisualInputsRef.current = savedInput;
    const prepassRun = runVisualDesignPrepass(savedInput, epoch);
    const prepassPromise = prepassRun.then((result) => (result.ok ? result.visualDesign : null));
    pendingVisualPrepassRef.current = prepassPromise;

    if (session.anonymous) {
      void draft.saveLocalDraft();
      const actionId = session.rememberVisualReveal(savedInput, null, prepassPromise);
      void prepassRun.then((result) => {
        if (!jobs.isCurrentTurn(epoch) || !result.ok || !result.visualDesign.trim()) {
          return;
        }
        const currentStored = readPendingPostAuthAction(draftScope);
        if (currentStored?.kind !== "visual_reveal" || currentStored.id !== actionId) {
          return;
        }
        const trimmed = result.visualDesign.trim();
        writePendingPostAuthAction(draftScope, {
          id: actionId,
          kind: "visual_reveal",
          savedAt: Date.now(),
          visualDesign: trimmed,
          creationTraitIds: [],
          visualNote: savedInput.visualNote,
        });
        void draft.saveLocalDraft({
          ...profile.latestSnapshotRef.current,
          visualDesign: trimmed,
        });
      });
      session.setOnboardingSignupOpen(true);
      return true;
    }

    const outcome = await prepassRun;
    if (!jobs.isCurrentTurn(epoch) || (!outcome.ok && outcome.stale)) return false;
    if (!outcome.ok || !outcome.visualDesign.trim()) {
      // Keep the user's selected visual ingredients and note intact so they can retry
      // rather than burning an image generation with a stale visual brief.
      throw outcome.ok ? new Error("Could not prepare visual brief yet.") : outcome.cause;
    }
    return (await startReveal(outcome.visualDesign.trim())) && jobs.isCurrentTurn(epoch);
  }

  const resumeAfterAuth = useEffectEvent(() => {
    if (session.accountChanged()) return;
    if (session.pendingRevealAfterAuth) {
      session.setPendingRevealAfterAuth(false);
      clearPendingPostAuthAction(draftScope);
      let active = true;
      const runPostAuthArtwork = async () => {
        session.setOnboardingSignupOpen(false);
        if (!isEditing && !jobs.imageGenerationBlocked) {
          session.setRevealStageOpen(true);
        }
        let resolvedDesign = pendingVisualPrepassRef.current
          ? await pendingVisualPrepassRef.current
          : null;
        if (!active || !jobs.isCurrentTurn(epoch)) return;
        const savedInputs = pendingVisualInputsRef.current;
        let retryCause: unknown = null;
        if (!resolvedDesign?.trim() && savedInputs) {
          // Retry once now that the user is authenticated, preserving their Act II tags & note.
          const retryEpoch = ++generationEpochRef.current;
          const retryOutcome = await runVisualDesignPrepass(savedInputs, retryEpoch);
          if (
            !active ||
            !jobs.isCurrentTurn(retryEpoch) ||
            (!retryOutcome.ok && retryOutcome.stale)
          )
            return;
          if (retryOutcome.ok && retryOutcome.visualDesign.trim()) {
            resolvedDesign = retryOutcome.visualDesign.trim();
          } else if (!retryOutcome.ok) {
            retryCause = retryOutcome.cause;
          }
        }

        if (!resolvedDesign?.trim()) {
          // Pre-pass failed even after retry: keep traits & visual note intact and require
          // explicit retry instead of spending an image credit on the wrong brief.
          session.setRevealStageOpen(false);
          session.restoreVisualInputs();
          jobs.setAiError(
            retryCause ??
              new Error("Could not prepare your character's visual brief. Try again when ready."),
          );
          preservePendingCreationRef.current = false;
          return;
        }

        await startReveal(resolvedDesign.trim());
        preservePendingCreationRef.current = false;
      };
      const epoch = generationEpochRef.current;
      void runPostAuthArtwork();
      return () => {
        active = false;
      };
    }

    if (pendingChatSendAfterAuthRef.current) {
      const pendingChat = pendingChatSendAfterAuthRef.current;
      pendingChatSendAfterAuthRef.current = null;
      clearPendingPostAuthAction(draftScope);
      if (pendingChat.creationTraitIds.length > 0) {
        session.setCreationTraitIds(pendingChat.creationTraitIds as AgentCreationTraitId[]);
      }
      if (pendingChat.sections.length > 0) {
        session.setConversation((current) => ({
          stage: current?.stage ?? "character",
          messages: current?.messages ?? [],
          input: current?.input ?? "",
          ended: current?.ended ?? false,
          sections: pendingChat.sections as CharacterSection[],
        }));
        session.setConversationKey((value) => value + 1);
      }
      session.setPendingAutoSend({
        id: createRequestId(),
        text: pendingChat.text,
      });
      preservePendingCreationRef.current = false;
      return;
    }

    preservePendingCreationRef.current = false;
  });

  // Keep the signup handoff queued until image admission is known. Text-only
  // continuations can resume as soon as draft recovery finishes.
  const waitingForActivity = session.pendingRevealAfterAuth && jobs.generations.loading;
  useEffect(() => {
    if (session.authenticated && draft.remoteReady && draft.draftReady && !waitingForActivity)
      return resumeAfterAuth();
  }, [session.authenticated, draft.remoteReady, draft.draftReady, waitingForActivity]);

  return handlePrepareVisualReveal;
}
