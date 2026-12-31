"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  isAgentCreationAction,
  type AgentCreationAction,
  type CreationStage,
} from "@influence/engine/agent-creation-assistant";
import {
  AnonymousHumanCheck,
  type AnonymousHumanCheckState,
} from "@/components/anonymous-human-check";
import { useCreatorBarTransition } from "@/components/creator-bar-transition";
import { apiFetch, ApiError, type AgentGender } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { AgentIssueNotice, useAgentIssue } from "./agent-issue";
import { PERSONAS } from "@/lib/personas";
import {
  ALL_AGENT_CREATION_TRAITS,
  type AgentCreationTraitId,
} from "@influence/engine/agent-creation-traits";
import { AgentGenderControl } from "./agent-gender-control";
import styles from "./agent-workspace.module.css";
import { AgentCreationIngredients } from "./agent-creation-ingredients";
import { GuidedCharacterField } from "./guided-character-field";

const labels = {
  name: "Name",
  personaKey: "Archetype",
  gender: "Gender",
  personality: "Character prompt",
  strategyStyle: "Influence strategy",
  werewolfStrategyStyle: "Werewolf strategy",
  backstory: "Backstory",
  performanceInstructions: "Performance",
  visualDesign: "Appearance",
};
export type CharacterSection = keyof typeof labels;
export type CharacterChatProfile = Record<CharacterSection, string>;

const openingReplies = {
  character:
    "Your character can play Influence and Werewolf, with separate strategy notes for each game. Would your character win people over, seek control, or surprise everyone? Tell me what sounds fun to play.",
  review:
    "Tell me anything you want to tweak, describe their look, or press ↑ to bring them to life.",
  editing:
    "What would you like to change? Choose a section above, or tell me what you have in mind.",
};

export interface CharacterConversationMessage {
  role: "user" | "assistant";
  text: string;
  tags?: string[];
}

export interface CharacterConversation {
  stage: CreationStage | null;
  messages: CharacterConversationMessage[];
  input: string;
  sections: CharacterSection[];
  ended: boolean;
  continuationToken?: string;
}

export interface CreationTurnOutcome {
  action?: AgentCreationAction;
  reply: string;
  hasCharacter: boolean;
  visualDesign?: string;
  continuationToken?: string;
  stale?: boolean;
}

function formatMessageForHistory(message: CharacterConversationMessage): string {
  const parts = [
    message.text.trim(),
    message.tags?.length ? message.tags.join(", ") : "",
  ].filter(Boolean);
  return `${message.role}: ${parts.join(" · ")}`.slice(0, 2000);
}

function CreationMessageBubble({
  message,
}: {
  message: CharacterConversationMessage;
}) {
  const isUser = message.role === "user";
  const text = message.text.trim();
  const tags = message.tags?.filter(Boolean) ?? [];
  return (
    <div
      className={`agent-creation-bubble w-fit max-w-[90%] rounded-2xl border px-3.5 py-2 text-sm leading-6 sm:max-w-xl ${isUser ? "ml-auto rounded-br-sm border-amber-200/25 bg-[#514026]/65 text-amber-50" : "rounded-bl-sm border-amber-100/15 bg-[#17120d]/85 text-white/90"}`}
    >
      {text && <p className="m-0 whitespace-pre-wrap">{text}</p>}
      {tags.length > 0 && (
        <div
          data-message-tags
          className={`flex flex-wrap gap-1.5 ${text ? "mt-2" : ""} ${isUser ? "justify-end" : ""}`}
        >
          {tags.map((tag) => (
            <span
              key={tag}
              data-message-tag={tag}
              className="inline-flex items-center rounded-full border border-amber-200/25 bg-black/25 px-2.5 py-0.5 text-xs font-medium leading-5 text-amber-100/95"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function AgentCreationChat({
  onIssue,
  inlineIssueNotice,
  cancelNonce = 0,
  preferences,
  composerNotice,
  editing = false,
  conversation,
  onConversationChange,
  scope,
  onGenderChange,
  onIdentityChange,
  profile,
  onCreationTurn,
  onAppearance,
  busy,
  updatingFields = [],
  blocked,
  headRequired,
  hasImage,
  onHeadshot,
  creationTraitIds = [],
  onCreationTraitIdsChange,
  anonymous = false,
  anonymousUsageReady = true,
  anonymousUsed = false,
  anonymousRemaining,
  humanSessionValid = false,
  onAnonymousMessage,
  onRequireAccount,
  onPrepareVisualReveal,
  visualPrepassBusy = false,
  artworkStarted = false,
  pendingHandoffPrompt = null,
  autoSendRequest,
  onAutoSendConsumed,
}: {
  onIssue?: (cause: unknown) => void;
  inlineIssueNotice?: ReactNode;
  cancelNonce?: number;
  preferences?: ReactNode;
  composerNotice?: ReactNode;
  editing?: boolean;
  conversation?: CharacterConversation;
  onConversationChange?: (value: CharacterConversation) => void;
  scope?: { section: CharacterSection };
  onGenderChange?: (value: AgentGender) => void;
  onIdentityChange?: (section: "name" | "personaKey", value: string) => void;
  anonymous?: boolean;
  anonymousUsageReady?: boolean;
  anonymousUsed?: boolean;
  anonymousRemaining?: number;
  humanSessionValid?: boolean;
  onAnonymousMessage?: (
    message: string,
    turnstileToken?: string,
    context?: {
      history: string[];
      draft: CharacterChatProfile;
      sections?: CharacterSection[];
      continuationToken?: string;
    },
  ) => Promise<CreationTurnOutcome>;
  onCreationTurn?: (input: {
    message: string;
    creationTraitIds: AgentCreationTraitId[];
    history: string[];
    draft: CharacterChatProfile;
    sections: CharacterSection[];
    hasImage: boolean;
    editing: boolean;
    continuationToken?: string;
  }) => Promise<CreationTurnOutcome>;
  onRequireAccount?: (pendingSend?: {
    text: string;
    creationTraitIds: AgentCreationTraitId[];
    sections: CharacterSection[];
  }) => void;
  onPrepareVisualReveal?: (input: {
    creationTraitIds: AgentCreationTraitId[];
    visualNote: string;
    precomputedVisualDesign?: string;
  }) => Promise<boolean | void> | boolean | void;
  visualPrepassBusy?: boolean;
  artworkStarted?: boolean;
  pendingHandoffPrompt?: string | null;
  autoSendRequest?: {
    id: string;
    text: string;
    turnstileToken?: string;
  } | null;
  onAutoSendConsumed?: (id: string) => void;
  creationTraitIds?: AgentCreationTraitId[];
  onCreationTraitIdsChange?: (ids: AgentCreationTraitId[]) => void;
  profile: CharacterChatProfile;
  onAppearance: (
    description: string,
    operation: "create" | "edit",
    precomputedVisualDesign?: string,
  ) => Promise<boolean>;
  busy: boolean;
  updatingFields?: CharacterSection[];
  blocked: boolean;
  headRequired: boolean;
  hasImage: boolean;
  onHeadshot: () => void;
}) {
  const [stageOverride, setStage] = useState<CreationStage | null>(
    conversation?.stage ?? null,
  );
  useEffect(() => {
    if (artworkStarted && stageOverride === "appearance") {
      setStage("portrait");
    }
  }, [artworkStarted, stageOverride]);
  const [messages, setMessages] = useState<CharacterConversationMessage[]>(
    conversation?.messages ?? [],
  );
  const [input, setInput] = useState(conversation?.input ?? "");
  const [sections, setSections] = useState<CharacterSection[]>(
    conversation?.sections ?? [],
  );
  const [continuationToken, setContinuationToken] = useState<string | undefined>(
    conversation?.continuationToken,
  );
  const [ingredientsOpen, setIngredientsOpen] = useState(false);
  const [selectionVersion, setSelectionVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState<CharacterConversationMessage | null>(
    null,
  );
  const [ended, setEnded] = useState(conversation?.ended ?? false);

  useEffect(() => {
    onConversationChange?.({
      stage: stageOverride,
      messages,
      input,
      sections,
      ended,
      ...(continuationToken ? { continuationToken } : {}),
    });
  }, [
    stageOverride,
    messages,
    input,
    sections,
    ended,
    continuationToken,
    onConversationChange,
  ]);

  const [error, updateError] = useAgentIssue("assistant");
  function setError(cause: unknown) {
    updateError(cause);
    onIssue?.(cause);
  }
  const [poolBusy, setPoolBusy] = useState(false);
  const { TURNSTILE_SITE_KEY: siteKey } = useRuntimeConfig();
  const [inlineHumanProof, setInlineHumanProof] = useState("");
  const [inlineHumanState, setInlineHumanState] =
    useState<AnonymousHumanCheckState>("idle");
  const [humanCheckResetKey, setHumanCheckResetKey] = useState(0);
  const [pendingDirectSend, setPendingDirectSend] = useState<string | null>(null);
  const [failedDirectSend, setFailedDirectSend] = useState<string | null>(null);
  const [forceInlineHumanCheck, setForceInlineHumanCheck] = useState(false);

  const autoSentIds = useRef<Set<string>>(new Set());
  const inFlight = useRef(false);
  const activeSendId = useRef(0);
  const activeOriginalInput = useRef("");
  const handledCancelNonce = useRef(cancelNonce);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerShell = useRef<HTMLDivElement>(null);
  const composerDock = useRef<HTMLDivElement>(null);
  const { isTargetHidden, registerTarget } = useCreatorBarTransition();
  const handledScope = useRef<typeof scope>(undefined);
  const chatLog = useRef<HTMLDivElement>(null);

  const hasCharacter = Boolean(profile.personality.trim() || hasImage);
  const characterName = profile.name.trim() || "your character";
  const locked = busy || pending || blocked || visualPrepassBusy;
  const working = pending || busy || visualPrepassBusy;
  const effectiveAnonymousRemaining =
    anonymousRemaining ?? (anonymousUsed ? 0 : 3);
  const ingredientMode: "character" | "appearance" = hasCharacter
    ? "appearance"
    : "character";
  const hasIngredients = creationTraitIds.length > 0;
  const verifyingHuman = pendingDirectSend !== null && !working;
  const autoSendStarting = Boolean(
    autoSendRequest &&
      !ended &&
      !(anonymous && anonymousUsed) &&
      (!anonymous ||
        !siteKey ||
        humanSessionValid ||
        Boolean(autoSendRequest.turnstileToken)),
  );
  const handoffWaiting = Boolean(
    pendingHandoffPrompt?.trim() &&
      !working &&
      !verifyingHuman &&
      !(anonymous && anonymousUsed),
  );
  const showEnded = ended && !handoffWaiting;
  const composerBusy =
    working || autoSendStarting || verifyingHuman || handoffWaiting;

  const canDirectBringToLife =
    hasCharacter &&
    !handoffWaiting &&
    !hasImage &&
    !editing &&
    !ended &&
    !sections.length &&
    Boolean(onPrepareVisualReveal);
  const readyForDirectReveal =
    canDirectBringToLife && !input.trim() && !composerBusy;

  // The allowance read establishes the visitor cookie used to sign the proof.
  // A concurrent warm request can otherwise race it and bind to a different visitor.
  const showInlineHumanCheck =
    anonymous &&
    anonymousUsageReady &&
    !anonymousUsed &&
    !ended &&
    !working &&
    !readyForDirectReveal &&
    Boolean(siteKey) &&
    !humanSessionValid &&
    (!autoSendRequest?.turnstileToken || forceInlineHumanCheck);

  const pendingPromptText = (
    pendingDirectSend ??
    (autoSendStarting ? autoSendRequest?.text : null) ??
    (handoffWaiting ? pendingHandoffPrompt : null) ??
    ""
  ).trim();
  const activePendingMessage: CharacterConversationMessage | null =
    submitted ??
    (pendingPromptText ? { role: "user", text: pendingPromptText } : null);
  const showAssistantThinking =
    working ||
    handoffWaiting ||
    autoSendStarting ||
    (verifyingHuman && !showInlineHumanCheck);
  const showExistingCharacter = hasCharacter && !handoffWaiting;

  const openingMessage: CharacterConversationMessage = {
    role: "assistant",
    text: editing
      ? openingReplies.editing
      : hasCharacter
        ? openingReplies.review
        : openingReplies.character,
  };
  const visibleMessages = messages.length ? messages : [openingMessage];

  // Auto-scroll chat transcript to latest message.
  useEffect(() => {
    if (chatLog.current) {
      chatLog.current.scrollTop = chatLog.current.scrollHeight;
    }
  }, [messages, submitted, pendingPromptText, showAssistantThinking]);

  // Release an invalidated in-flight send immediately (e.g. after a failed Discard)
  // and restore the pending user prompt without letting the stale request disturb later turns.
  useEffect(() => {
    if (cancelNonce === handledCancelNonce.current) return;
    handledCancelNonce.current = cancelNonce;
    if (!inFlight.current) return;
    activeSendId.current += 1;
    inFlight.current = false;
    setPending(false);
    setSubmitted(null);
    const restored = activeOriginalInput.current;
    activeOriginalInput.current = "";
    if (restored) {
      setInput((current) => current || restored);
    }
  }, [cancelNonce]);

  // Register composer shell for shared-element glide from `/` or `/season-1/create`.
  useLayoutEffect(() => {
    registerTarget(composerShell.current);
    return () => registerTarget(null);
  }, [registerTarget, ended]);

  // Auto-size single-line textarea cleanly without manual resize handles.
  useEffect(() => {
    const el = composer.current;
    if (!el) return;
    if (composerBusy || !input) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight || 0, 112);
    if (nextHeight > 0) el.style.height = `${nextHeight}px`;
  }, [input, composerBusy]);

  // Close floating ingredients popover on outside click or Escape.
  useEffect(() => {
    if (!ingredientsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        composerDock.current &&
        event.target instanceof Node &&
        !composerDock.current.contains(event.target)
      ) {
        setIngredientsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIngredientsOpen(false);
        composer.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [ingredientsOpen]);

  // Close popover when busy or ended.
  useEffect(() => {
    if (composerBusy || ended) setIngredientsOpen(false);
  }, [composerBusy, ended]);

  function selectSection(section: CharacterSection) {
    setSelectionVersion((current) => current + 1);
    setSections([section]);
    setStage(
      section === "visualDesign"
        ? hasImage
          ? "portrait"
          : "appearance"
        : "review",
    );
    composer.current?.focus();
  }

  function selectedTagLabelsFor(ids: readonly AgentCreationTraitId[]): string[] {
    return ids.flatMap((id) => {
      const label = ALL_AGENT_CREATION_TRAITS.find(
        (trait) => trait.id === id,
      )?.label;
      return label ? [label] : [];
    });
  }

  async function launchDirectVisualReveal(
    visualNote: string,
    precomputedVisualDesign?: string,
  ) {
    if (!onPrepareVisualReveal) return;
    const selectedTags = selectedTagLabelsFor(creationTraitIds);
    const visualUserMessage: CharacterConversationMessage | null =
      !precomputedVisualDesign && (visualNote || selectedTags.length > 0)
        ? {
            role: "user",
            text: visualNote,
            ...(selectedTags.length ? { tags: selectedTags } : {}),
          }
        : null;
    setIngredientsOpen(false);
    setInput("");
    if (visualUserMessage) setSubmitted(visualUserMessage);
    const sendId = ++activeSendId.current;
    activeOriginalInput.current = visualNote;
    inFlight.current = true;
    setPending(true);
    setError(null);
    let succeeded = false;
    try {
      const accepted = await onPrepareVisualReveal({
        creationTraitIds,
        visualNote,
        ...(precomputedVisualDesign ? { precomputedVisualDesign } : {}),
      });
      if (accepted === false || sendId !== activeSendId.current) return;
      if (visualUserMessage) {
        setMessages((current) => {
          const base = current.length ? current : [openingMessage];
          const last = base[base.length - 1];
          const duplicate =
            last?.role === "user" &&
            last.text === visualUserMessage.text &&
            (last.tags?.join(",") ?? "") ===
              (visualUserMessage.tags?.join(",") ?? "");
          if (duplicate) return base;
          return [...base, visualUserMessage];
        });
      }
      setStage("portrait");
      succeeded = true;
    } catch (cause) {
      if (sendId !== activeSendId.current) return;
      if (visualNote) setInput(visualNote);
      setError(cause);
    } finally {
      if (sendId === activeSendId.current) {
        activeOriginalInput.current = "";
        if (!succeeded && visualNote) setInput((current) => current || visualNote);
        setSubmitted(null);
        inFlight.current = false;
        setPending(false);
      }
    }
  }

  async function send(
    text = input,
    options?: { turnstileToken?: string },
  ) {
    if (inFlight.current || locked || ended) return;

    const trimmedText = text.trim();

    // Fast path: Character exists, input is empty (with or without visual pills) -> go straight to Bring to Life!
    if (canDirectBringToLife && !trimmedText) {
      await launchDirectVisualReveal("");
      return;
    }

    if (!trimmedText && !hasIngredients) return;

    // When anonymous turns are exhausted, preserve any typed non-empty request for authenticated continuation
    // rather than assuming it is visual consent (empty ↑ still launches Bring to Life above).
    if (anonymous && anonymousUsed) {
      onRequireAccount?.({
        text: trimmedText,
        creationTraitIds: [...creationTraitIds],
        sections: [...sections],
      });
      return;
    }

    const effectiveTurnstileToken =
      options?.turnstileToken || inlineHumanProof || undefined;
    if (
      anonymous &&
      !anonymousUsed &&
      Boolean(siteKey) &&
      !humanSessionValid &&
      !effectiveTurnstileToken
    ) {
      setIngredientsOpen(false);
      if (inlineHumanState === "error" || inlineHumanState === "unavailable") {
        setInlineHumanState("idle");
        setHumanCheckResetKey((value) => value + 1);
      }
      setForceInlineHumanCheck(true);
      setFailedDirectSend(null);
      setPendingDirectSend(text);
      return;
    }

    const selectedTagLabels = selectedTagLabelsFor(creationTraitIds);
    const submittedMessage: CharacterConversationMessage = {
      role: "user",
      text: trimmedText,
      ...(selectedTagLabels.length ? { tags: selectedTagLabels } : {}),
    };
    const requestMessage =
      trimmedText ||
      (ingredientMode === "appearance"
        ? "Design their appearance using these look & style ingredients."
        : "Create a character from these ingredients.");
    const originalInput = text || input;
    const sendId = ++activeSendId.current;
    activeOriginalInput.current = originalInput;
    let succeeded = false;

    setIngredientsOpen(false);
    setForceInlineHumanCheck(false);
    setFailedDirectSend(null);
    setSubmitted(submittedMessage);
    setInput("");
    setPendingDirectSend(null);
    inFlight.current = true;
    setPending(true);
    setError(null);
    setPoolBusy(false);

    try {
      const historyWindow = messages.length
        ? visibleMessages.slice(anonymous ? -10 : -24).map(formatMessageForHistory)
        : [];

      let turn: CreationTurnOutcome;
      if (anonymous && onAnonymousMessage) {
        turn = await onAnonymousMessage(requestMessage, effectiveTurnstileToken, {
          history: historyWindow,
          draft: profile,
          ...(sections.length ? { sections } : {}),
          ...(continuationToken ? { continuationToken } : {}),
        });
      } else if (onCreationTurn) {
        turn = await onCreationTurn({
          message: requestMessage,
          creationTraitIds,
          history: historyWindow,
          draft: profile,
          sections,
          hasImage,
          editing,
          ...(continuationToken ? { continuationToken } : {}),
        });
      } else {
        const raw = await apiFetch<{
          action?: unknown;
          reply?: unknown;
          profile?: { visualDesign?: string } | null;
          continuationToken?: string;
        }>("/api/agent-profiles/creation-turn", {
          method: "POST",
          body: JSON.stringify({
            message: requestMessage,
            creationTraitIds,
            history: historyWindow,
            draft: profile,
            sections,
            hasImage,
            editing,
            ...(continuationToken ? { continuationToken } : {}),
          }),
          signal: AbortSignal.timeout(60_000),
        });
        if (
          !isAgentCreationAction(raw.action) ||
          typeof raw.reply !== "string" ||
          !raw.reply.trim()
        ) {
          throw new Error("Invalid creation turn response");
        }
        turn = {
          action: raw.action,
          reply: raw.reply.trim(),
          hasCharacter: Boolean(raw.profile),
          visualDesign: raw.profile?.visualDesign,
          continuationToken: raw.continuationToken,
        };
      }

      if (turn.stale || sendId !== activeSendId.current) {
        return;
      }

      if (turn.continuationToken) {
        setContinuationToken(turn.continuationToken);
      }

      const action = turn.action ?? (turn.hasCharacter ? "update_character" : "clarify");

      if (action === "end_abuse" || action === "end_fatigue") {
        setEnded(true);
        setMessages((current) => [
          ...(current.length ? current : [openingMessage]),
          submittedMessage,
          { role: "assistant", text: turn.reply },
        ]);
        onCreationTraitIdsChange?.([]);
        setSections([]);
        succeeded = true;
        return;
      }

      if (action === "bring_to_life" || action === "revise_image") {
        const activeTraitIds = [...creationTraitIds];
        if (action === "bring_to_life" && !editing && !hasImage && onPrepareVisualReveal) {
          const accepted = await onPrepareVisualReveal({
            creationTraitIds: activeTraitIds,
            visualNote: trimmedText,
            ...(turn.visualDesign?.trim()
              ? { precomputedVisualDesign: turn.visualDesign.trim() }
              : {}),
          });
          if (accepted === false || sendId !== activeSendId.current) return;
        } else {
          const accepted = await onAppearance(
            requestMessage,
            action === "revise_image" ? "edit" : "create",
            turn.visualDesign?.trim() || undefined,
          );
          if (!accepted || sendId !== activeSendId.current) return;
        }
        setMessages((current) => [
          ...(current.length ? current : [openingMessage]),
          submittedMessage,
          { role: "assistant", text: turn.reply },
        ]);
        onCreationTraitIdsChange?.([]);
        setSections([]);
        setStage("portrait");
        succeeded = true;
        return;
      }

      if (turn.hasCharacter || action === "update_character") {
        setStage("review");
      }
      setMessages((current) => [
        ...(current.length ? current : [openingMessage]),
        submittedMessage,
        { role: "assistant", text: turn.reply },
      ]);
      onCreationTraitIdsChange?.([]);
      setSections([]);
      succeeded = true;
    } catch (cause) {
      if (sendId !== activeSendId.current) return;
      setPoolBusy(
        cause instanceof ApiError && cause.code === "anonymous_pool_busy",
      );
      if (
        cause instanceof ApiError &&
        (cause.code === "human_verification_required" ||
          cause.code === "human_verification_unavailable")
      ) {
        setInlineHumanProof("");
        setForceInlineHumanCheck(true);
        setHumanCheckResetKey((value) => value + 1);
      }
      setError(cause);
    } finally {
      if (sendId === activeSendId.current) {
        activeOriginalInput.current = "";
        if (!succeeded) setInput((current) => current || originalInput);
        setSubmitted(null);
        inFlight.current = false;
        setPending(false);
      }
    }
  }

  useEffect(() => {
    if (pendingDirectSend === null || locked || ended || inFlight.current) return;
    if (!anonymous || !siteKey || humanSessionValid || anonymousUsed) {
      const queued = pendingDirectSend;
      setPendingDirectSend(null);
      setForceInlineHumanCheck(false);
      void send(queued);
      return;
    }
    if (inlineHumanProof) {
      const queued = pendingDirectSend;
      setPendingDirectSend(null);
      void send(queued, { turnstileToken: inlineHumanProof });
      return;
    }
    if (inlineHumanState === "error" || inlineHumanState === "unavailable") {
      const queued = pendingDirectSend;
      setPendingDirectSend(null);
      setFailedDirectSend(queued);
      if (queued) {
        setInput((current) => current || queued);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- send reads current render closures intentionally
  }, [
    pendingDirectSend,
    inlineHumanProof,
    inlineHumanState,
    locked,
    ended,
    anonymous,
    anonymousUsed,
    humanSessionValid,
    siteKey,
  ]);

  useEffect(() => {
    if (!autoSendRequest || locked || ended || inFlight.current) return;
    if (autoSentIds.current.has(autoSendRequest.id)) return;
    autoSentIds.current.add(autoSendRequest.id);
    onAutoSendConsumed?.(autoSendRequest.id);
    if (anonymous && anonymousUsed) {
      setInput(autoSendRequest.text);
      onRequireAccount?.({
        text: autoSendRequest.text,
        creationTraitIds: [...creationTraitIds],
        sections: [...sections],
      });
      return;
    }
    if (
      anonymous &&
      Boolean(siteKey) &&
      !humanSessionValid &&
      !autoSendRequest.turnstileToken &&
      !inlineHumanProof
    ) {
      setIngredientsOpen(false);
      setFailedDirectSend(null);
      setForceInlineHumanCheck(true);
      setPendingDirectSend(autoSendRequest.text);
      return;
    }
    void send(autoSendRequest.text, {
      turnstileToken:
        autoSendRequest.turnstileToken || inlineHumanProof || undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot campaign auto-send keyed by request id
  }, [
    autoSendRequest,
    locked,
    ended,
    anonymous,
    anonymousUsed,
    siteKey,
    inlineHumanProof,
    onAutoSendConsumed,
    onRequireAccount,
  ]);

  useEffect(() => {
    if (scope && handledScope.current !== scope) {
      handledScope.current = scope;
      setSections([scope.section]);
      setStage(
        scope.section === "visualDesign"
          ? hasImage
            ? "portrait"
            : "appearance"
          : "review",
      );
      composer.current?.focus();
    }
  }, [scope, hasImage]);

  const controlsLocked = locked || verifyingHuman || handoffWaiting || autoSendStarting;

  const sendButtonDisabled =
    controlsLocked ||
    (!readyForDirectReveal && !input.trim() && !hasIngredients);

  const sendButtonLabel =
    working || handoffWaiting || autoSendStarting
      ? "Assistant working"
      : verifyingHuman
        ? "Verifying…"
        : readyForDirectReveal
          ? `Bring ${characterName} to life`
          : "Send";

  const microHint = (() => {
    if (showEnded || handoffWaiting) return "";
    if (anonymous) {
      if (anonymousUsed) {
        return hasCharacter
          ? `Free refinements used · Press ↑ blank to bring ${characterName} to life, or sign up to keep editing`
          : "Free messages used · Create a free account to continue";
      }
      if (hasCharacter) {
        return `${effectiveAnonymousRemaining} free ${effectiveAnonymousRemaining === 1 ? "refinement" : "refinements"} left · Press ↑ blank to bring ${characterName} to life`;
      }
      return effectiveAnonymousRemaining === 3
        ? "Up to 3 free House messages before sign-up"
        : `${effectiveAnonymousRemaining} free ${effectiveAnonymousRemaining === 1 ? "message" : "messages"} left before sign-up`;
    }
    if (canDirectBringToLife) {
      return input.trim()
        ? "Enter to send · Shift+Enter for new line"
        : `Press ↑ anytime to bring ${characterName} to life`;
    }
    return "";
  })();

  const selectedChips =
    submitted !== null || handoffWaiting
      ? []
      : selectedTagLabelsFor(creationTraitIds);

  return (
    <>
      <div className="agent-creation-stage relative mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-4 sm:px-8">
        <section
          aria-label="Character fixtures"
          className={`agent-creation-visual relative z-10 mx-auto w-full ${showExistingCharacter ? "agent-creation-visual-filled" : "agent-creation-visual-empty"}`}
        >
          {!showExistingCharacter ? (
            <div className="agent-creation-empty mx-auto flex h-full w-full max-w-3xl flex-col items-center justify-center py-4 text-center">
              <div
                data-updating={composerBusy || undefined}
                className="agent-creation-empty-mark flex size-36 items-center justify-center rounded-full border border-amber-200/30 bg-[#100d18]/60 shadow-[0_0_90px_rgba(211,164,80,0.16)] sm:size-48"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- the existing House brand asset */}
                <img
                  src="/logo.png"
                  alt=""
                  className="size-24 object-contain mix-blend-screen sm:size-32"
                />
              </div>
              <h2 className="mt-4 text-xl font-semibold tracking-tight text-amber-50 sm:mt-6 sm:text-2xl">
                Your character starts here.
              </h2>
              <p className="mt-2 max-w-md text-sm leading-6 text-white/70">
                Start with a name, a motive, or a way they would play. The House
                will help you shape the rest.
              </p>
            </div>
          ) : (
            <div className="agent-creation-summary mx-auto flex w-full max-w-5xl items-start gap-4 p-2">
              <div className="agent-creation-fixture-grid grid min-w-0 flex-1 grid-cols-2 gap-2 sm:grid-cols-3">
                {(Object.keys(labels) as CharacterSection[]).map((section) =>
                  section === "gender" && onGenderChange ? (
                    <AgentGenderControl
                      key={section}
                      value={profile.gender}
                      onChange={onGenderChange}
                      disabled={controlsLocked}
                      updating={updatingFields.includes(section)}
                    />
                  ) : (
                    <GuidedCharacterField
                      key={section}
                      section={section}
                      label={labels[section]}
                      value={profile[section]}
                      disabled={controlsLocked}
                      aiDisabled={controlsLocked || ended}
                      selected={sections.includes(section)}
                      updating={updatingFields.includes(section)}
                      onRefine={() => selectSection(section)}
                      onApply={
                        onIdentityChange &&
                        (section === "name" || section === "personaKey")
                          ? (value) => onIdentityChange(section, value)
                          : undefined
                      }
                    />
                  ),
                )}
              </div>
            </div>
          )}
        </section>

        <div
          ref={chatLog}
          role="log"
          aria-label="Character creation conversation"
          aria-live="polite"
          aria-relevant="additions text"
          className="agent-creation-chat-log mx-auto w-full max-w-3xl"
          hidden={!messages.length && !activePendingMessage && !showAssistantThinking && !editing}
        >
          <div
            className="agent-creation-message-stack ph-no-capture space-y-2.5 px-1 pb-4 pt-3"
            data-analytics-mask
          >
            {!handoffWaiting &&
              visibleMessages.map((message, index) =>
                !editing &&
                index === 0 &&
                message.text === openingReplies.character &&
                (activePendingMessage !== null || messages.length > 0) ? null : (
                  <CreationMessageBubble
                    key={`${index}-${message.text}-${message.tags?.join(",") ?? ""}`}
                    message={message}
                  />
                ),
              )}
            {activePendingMessage !== null && (
              <CreationMessageBubble message={activePendingMessage} />
            )}
            {showAssistantThinking && (
              <div
                role="status"
                aria-label="Assistant typing"
                className="agent-creation-bubble flex w-fit gap-1 rounded-2xl rounded-bl-sm border border-amber-100/15 bg-[#15111f]/75 px-4 py-3"
              >
                {[0, 1, 2].map((dot) => (
                  <span
                    key={dot}
                    aria-hidden="true"
                    className="size-1.5 animate-pulse rounded-full bg-amber-100/70 motion-reduce:animate-none"
                    style={{ animationDelay: `${dot * 180}ms` }}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <footer className="agent-creation-dock relative z-20 shrink-0 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 sm:px-8">
        <div
          ref={composerDock}
          className="relative mx-auto w-full max-w-3xl"
        >
          {/* Floating zero-reflow human verification anchored above the composer */}
          {showInlineHumanCheck && (
            <div
              className={`absolute bottom-[calc(100%+8px)] left-0 right-0 z-30 ${
                ingredientsOpen ? "invisible pointer-events-none" : ""
              }`}
            >
              <AnonymousHumanCheck
                variant="creator"
                resetKey={humanCheckResetKey}
                pending={verifyingHuman}
                promptNotice={
                  pendingDirectSend !== null && inlineHumanState !== "warming"
                    ? "Complete the quick human check to send your message."
                    : undefined
                }
                onProofChange={setInlineHumanProof}
                onStateChange={setInlineHumanState}
                onRetry={() => {
                  if (failedDirectSend !== null) {
                    const retryText = failedDirectSend;
                    setFailedDirectSend(null);
                    setPendingDirectSend(retryText);
                  }
                }}
              />
            </div>
          )}

          {/* Floating zero-reflow ingredients popover anchored above the composer */}
          {!ended && ingredientsOpen && onCreationTraitIdsChange && (
            <div
              role="dialog"
              aria-label={
                ingredientMode === "appearance"
                  ? "Look & style ingredients"
                  : "Character ideas"
              }
              className="agent-creation-popover absolute bottom-[calc(100%+8px)] left-0 right-0 z-40 rounded-2xl p-3"
            >
              <AgentCreationIngredients
                key={ingredientMode}
                mode={ingredientMode}
                selected={submitted !== null ? [] : creationTraitIds}
                onChange={(next) => {
                  setFailedDirectSend(null);
                  onCreationTraitIdsChange(next);
                }}
                disabled={controlsLocked}
                showSelected={false}
                onClose={() => setIngredientsOpen(false)}
              />
            </div>
          )}

          <div className="space-y-2">

          {inlineIssueNotice ?? (!onIssue && error ? (
            <AgentIssueNotice
              issue={error}
              onAction={
                error.recovery === "sign_in"
                  ? () => onRequireAccount?.()
                  : undefined
              }
            />
          ) : null)}

          {anonymous && poolBusy && (
            <div className="flex items-center gap-4 text-sm">
              <button
                type="button"
                onClick={() => onRequireAccount?.()}
                className="influence-button-primary min-h-10 rounded-lg px-4"
              >
                Create a free account
              </button>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setPoolBusy(false);
                  composer.current?.focus();
                }}
                className="min-h-10 text-amber-100/80"
              >
                Try again later
              </button>
            </div>
          )}

          {!working && !handoffWaiting && !!sections.length && (
            <div
              className={styles.refineContext}
              aria-label="Selected sections"
            >
              {sections.map((section) => (
                <div key={`${section}-${selectionVersion}`}>
                  <details
                    open={profile[section].length < 260}
                    className={
                      section !== "name" &&
                      section !== "personaKey" &&
                      section !== "gender"
                        ? "ph-no-capture"
                        : undefined
                    }
                  >
                    <summary>{labels[section]}</summary>
                    <p
                      data-analytics-mask={
                        section !== "name" &&
                        section !== "personaKey" &&
                        section !== "gender"
                          ? ""
                          : undefined
                      }
                    >
                      {section === "personaKey"
                        ? PERSONAS.find(
                            (persona) => persona.key === profile[section],
                          )?.name
                        : profile[section] || "No details yet."}
                    </p>
                  </details>
                  <button
                    key={`${section}-${selectionVersion}`}
                    type="button"
                    disabled={controlsLocked}
                    onClick={() =>
                      setSections((current) =>
                        current.filter((value) => value !== section),
                      )
                    }
                    aria-label={`Remove change ${labels[section]}`}
                    className="creation-section-pill"
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                </div>
              ))}
            </div>
          )}

          {anonymous && anonymousUsed && !poolBusy && !hasCharacter && (
            <button
              type="button"
              onClick={() => onRequireAccount?.()}
              className="min-h-10 text-sm text-amber-100"
            >
              Continue with a free account <span aria-hidden="true">↗</span>
            </button>
          )}

          {!showEnded && (
            <div
              ref={composerShell}
              className="agent-creation-composer-shell"
              data-updating={composerBusy || undefined}
              data-ready-reveal={readyForDirectReveal || undefined}
              data-handoff-hidden={isTargetHidden || undefined}
            >
              {selectedChips.length > 0 && onCreationTraitIdsChange && (
                <div
                  aria-label="Selected character ingredients"
                  className="flex flex-wrap gap-1.5 border-b border-amber-100/10 px-3 pb-1.5 pt-2"
                >
                  {creationTraitIds.map((id) => {
                    const label = ALL_AGENT_CREATION_TRAITS.find(
                      (trait) => trait.id === id,
                    )?.label;
                    if (!label) return null;
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={controlsLocked}
                        onClick={() =>
                          onCreationTraitIdsChange(
                            creationTraitIds.filter((value) => value !== id),
                          )
                        }
                        aria-label={`Remove ${label} ingredient`}
                        className="agent-ingredient-chip inline-flex items-center gap-1 rounded-full border border-amber-200/35 bg-amber-200/15 px-2.5 py-0.5 text-xs leading-4 text-amber-100 transition-colors hover:bg-amber-200/25 disabled:opacity-40"
                      >
                        <span>{label}</span>
                        <span aria-hidden="true">×</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-end gap-2.5 px-2.5 py-[9px]">
                {onCreationTraitIdsChange && (
                  <button
                    type="button"
                    disabled={controlsLocked}
                    aria-expanded={ingredientsOpen}
                    aria-haspopup="dialog"
                    aria-label={
                      ingredientMode === "appearance"
                        ? "Look & style"
                        : "Character ideas"
                    }
                    onClick={() => setIngredientsOpen((open) => !open)}
                    className={`agent-composer-trigger inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 ${
                      ingredientsOpen || hasIngredients
                        ? "border-amber-200/45 bg-amber-200/15 text-amber-100"
                        : "border-amber-100/15 bg-white/[.03] text-amber-100/75 hover:border-amber-200/35 hover:text-amber-50"
                    }`}
                  >
                    <span aria-hidden="true">✦</span>
                    <span className="hidden sm:inline">
                      {ingredientMode === "appearance" ? "Style" : "Ideas"}
                    </span>
                    {hasIngredients && (
                      <span className="inline-flex size-4 items-center justify-center rounded-full bg-amber-200/25 text-[10px] font-semibold text-amber-100">
                        {creationTraitIds.length}
                      </span>
                    )}
                  </button>
                )}

                <textarea
                  id="agent-creation-message"
                  data-updating={composerBusy || undefined}
                  disabled={composerBusy || verifyingHuman}
                  aria-busy={composerBusy || verifyingHuman || undefined}
                  ref={composer}
                  aria-label="Message the character assistant"
                  placeholder={
                    composerBusy
                      ? "Generating…"
                      : sections.length
                        ? `What should change about ${sections.map((section) => labels[section].toLowerCase()).join(" and ")}…`
                        : canDirectBringToLife
                          ? `Tweak anything, describe their look, or press ↑ to bring ${characterName} to life…`
                          : hasCharacter
                            ? "Tell me what to change about their personality, strategy, or look…"
                            : "Tell me about your character…"
                  }
                  value={composerBusy ? "" : input}
                  maxLength={1400}
                  onInput={(event) => {
                    setFailedDirectSend(null);
                    setInput(event.currentTarget.value);
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={1}
                  className="agent-creation-composer min-h-[38px] max-h-28 w-full flex-1 resize-none border-0 bg-transparent px-1 py-[7px] text-base leading-6 text-white placeholder:text-white/45 focus:outline-none"
                />

                <button
                  type="button"
                  aria-label={sendButtonLabel}
                  title={sendButtonLabel}
                  aria-busy={composerBusy || verifyingHuman}
                  data-ready-reveal={readyForDirectReveal || undefined}
                  disabled={sendButtonDisabled}
                  onClick={() => void send()}
                  className="agent-composer-submit group flex size-[38px] shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-200 disabled:opacity-35"
                >
                  <span
                    className={`flex size-[38px] items-center justify-center rounded-full transition-colors ${
                      readyForDirectReveal
                        ? "bg-[#e3c796] text-[#1a130b] shadow-[0_0_16px_rgba(227,199,150,0.4)] group-hover:bg-[#f0d9ad]"
                        : "bg-[#e1c698] text-[#1f170c] group-hover:bg-[#f0d9ad]"
                    }`}
                  >
                    {composerBusy || verifyingHuman ? (
                      <span
                        aria-hidden="true"
                        className="size-4 animate-spin rounded-full border-2 border-current/25 border-t-current motion-reduce:animate-none"
                      />
                    ) : (
                      <svg
                        aria-hidden="true"
                        width="17"
                        height="17"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M12 19V5m-6 6 6-6 6 6" />
                      </svg>
                    )}
                  </span>
                </button>
              </div>
            </div>
          )}

          {!showEnded && (
            <p
              aria-live="polite"
              className="min-h-[18px] px-1 text-[11px] leading-[18px] text-white/50"
            >
              {microHint}
            </p>
          )}

          {!handoffWaiting && hasImage && headRequired && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={locked}
                onClick={onHeadshot}
                className="influence-button-primary min-h-10 rounded-lg px-3 text-sm"
              >
                Confirm
              </button>
            </div>
          )}
          {preferences}
          {composerNotice}
          </div>
        </div>
      </footer>
    </>
  );
}
