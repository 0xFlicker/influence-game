"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  decodeCreationTurn,
  type CharacterEditCommand,
  type CreationStage,
} from "@influence/engine/agent-creation-assistant";
import {
  AnonymousHumanCheck,
  type AnonymousHumanCheckState,
} from "@/components/anonymous-human-check";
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
const replies = {
  character:
    "Your character can play Influence and Werewolf, with separate strategy notes for each game. Would your character win people over, seek control, or surprise everyone? Tell me what sounds fun to play.",
  review:
    "Does that feel right to you? You can say yes, tell me what to change, or edit a section above.",
  appearance:
    "What do they look like? Describe their face, body, clothing, colors, or any distinctive details.",
  portrait:
    "Your character is ready to review. You can also tell me what to change about their appearance.",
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
      className={`agent-creation-bubble w-fit max-w-[90%] rounded-2xl border px-3 py-2 text-sm leading-6 sm:max-w-xl ${isUser ? "ml-auto rounded-br-sm border-violet-300/25 bg-violet-400/20 text-violet-50" : "rounded-bl-sm border-amber-100/15 bg-[#15111f]/75 text-white/90"}`}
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
  preferences,
  composerNotice,
  editing = false,
  conversation,
  onConversationChange,
  scope,
  onGenderChange,
  onIdentityChange,
  profile,
  onGenerate,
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
  anonymousUsed = false,
  anonymousRemaining,
  humanSessionValid = false,
  onAnonymousMessage,
  onRequireAccount,
  onPrepareVisualReveal,
  visualPrepassBusy = false,
  artworkStarted = false,
  autoSendRequest,
  onAutoSendConsumed,
}: {
  onIssue?: (cause: unknown) => void;
  preferences?: ReactNode;
  composerNotice?: ReactNode;
  editing?: boolean;
  conversation?: CharacterConversation;
  onConversationChange?: (value: CharacterConversation) => void;
  scope?: { section: CharacterSection };
  onGenderChange?: (value: AgentGender) => void;
  onIdentityChange?: (section: "name" | "personaKey", value: string) => void;
  anonymous?: boolean;
  anonymousUsed?: boolean;
  anonymousRemaining?: number;
  humanSessionValid?: boolean;
  onAnonymousMessage?: (
    message: string,
    turnstileToken?: string,
    context?: { history: string[]; draft: CharacterChatProfile },
  ) => Promise<{ reply: string; hasCharacter: boolean }>;
  onRequireAccount?: () => void;
  onPrepareVisualReveal?: (input: {
    creationTraitIds: AgentCreationTraitId[];
    visualNote: string;
  }) => Promise<void> | void;
  visualPrepassBusy?: boolean;
  artworkStarted?: boolean;
  autoSendRequest?: {
    id: string;
    text: string;
    turnstileToken?: string;
  } | null;
  onAutoSendConsumed?: (id: string) => void;
  creationTraitIds?: AgentCreationTraitId[];
  onCreationTraitIdsChange?: (ids: AgentCreationTraitId[]) => void;
  profile: CharacterChatProfile;
  onGenerate: (
    message: string,
    sections: CharacterSection[],
    generateImages: boolean,
  ) => Promise<boolean>;
  onAppearance: (
    description: string,
    operation: "create" | "edit",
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
  const stage = stageOverride ?? (profile.personality ? "review" : "character");
  const [messages, setMessages] = useState<CharacterConversationMessage[]>(
    conversation?.messages ?? [],
  );
  const [input, setInput] = useState(conversation?.input ?? "");
  const [sections, setSections] = useState<CharacterSection[]>(
    conversation?.sections ?? [],
  );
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
    });
  }, [stageOverride, messages, input, sections, ended, onConversationChange]);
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
  const [forceInlineHumanCheck, setForceInlineHumanCheck] = useState(false);
  const autoSentIds = useRef<Set<string>>(new Set());
  const inFlight = useRef(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const handledScope = useRef<typeof scope>(undefined);
  const chatLog = useRef<HTMLDivElement>(null);
  const locked = busy || pending || blocked || visualPrepassBusy;
  const effectiveAnonymousRemaining =
    anonymousRemaining ?? (anonymousUsed ? 0 : 3);
  const ingredientMode =
    stage === "character" || stage === "review" ? "character" : "appearance";
  const showIngredients = stage === "character" || stage === "appearance";
  const hasIngredients = showIngredients && creationTraitIds.length > 0;
  const working = pending || busy || visualPrepassBusy;
  const autoSendStarting = Boolean(
    autoSendRequest &&
      !ended &&
      !(anonymous && anonymousUsed) &&
      (!anonymous || !siteKey || humanSessionValid || Boolean(autoSendRequest.turnstileToken)),
  );
  const composerBusy = working || autoSendStarting;
  const isActTwoVisualPick =
    stage === "appearance" && !editing && !hasImage && Boolean(onPrepareVisualReveal);
  const showInlineHumanCheck =
    anonymous &&
    !anonymousUsed &&
    !ended &&
    !working &&
    (stage === "character" || stage === "review") &&
    Boolean(siteKey) &&
    !humanSessionValid &&
    (!autoSendRequest?.turnstileToken || forceInlineHumanCheck);
  const hasCharacter = Boolean(profile.personality || hasImage);
  const openingMessage: CharacterConversationMessage = {
    role: "assistant",
    text: editing
      ? "What would you like to change? Choose a section above, or tell me what you have in mind."
      : replies[stage],
  };
  const visibleMessages = messages.length ? messages : [openingMessage];

  useEffect(() => {
    if (chatLog.current)
      chatLog.current.scrollTop = chatLog.current.scrollHeight;
  }, [messages, submitted, working]);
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

  function advanceAfterApproval() {
    setStage(hasImage ? "portrait" : "appearance");
    return hasImage
      ? headRequired
        ? replies.portrait
        : "Your character and images are ready. You can create your Agent, or tell me what else to change."
      : replies.appearance;
  }

  function approveCharacter() {
    if (stage !== "review" || locked || inFlight.current || ended) return;
    const reply = advanceAfterApproval();
    setMessages((current) => [
      ...(current.length ? current : [openingMessage]),
      { role: "user", text: "Yes, this character feels right." },
      { role: "assistant", text: reply },
    ]);
    setInput("");
    setSections([]);
    setError(null);
    onCreationTraitIdsChange?.([]);
    composer.current?.focus();
  }

  async function send(
    text = input,
    options?: { turnstileToken?: string },
  ) {
    if (isActTwoVisualPick && onPrepareVisualReveal) {
      if (inFlight.current || locked || ended) return;
      const visualNote = text.trim();
      const selectedVisualTags: string[] = creationTraitIds.flatMap((id) => {
        const label = ALL_AGENT_CREATION_TRAITS.find(
          (trait) => trait.id === id,
        )?.label;
        return label ? [label] : [];
      });
      const visualUserMessage: CharacterConversationMessage | null =
        visualNote || selectedVisualTags.length > 0
          ? {
              role: "user",
              text: visualNote,
              ...(selectedVisualTags.length ? { tags: selectedVisualTags } : {}),
            }
          : null;
      setInput("");
      if (visualUserMessage) setSubmitted(visualUserMessage);
      inFlight.current = true;
      setPending(true);
      setError(null);
      try {
        await onPrepareVisualReveal({
          creationTraitIds,
          visualNote,
        });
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
            return anonymous
              ? [...base, visualUserMessage]
              : [
                  ...base,
                  visualUserMessage,
                  { role: "assistant", text: replies.portrait },
                ];
          });
        }
      } catch (cause) {
        setInput(visualNote);
        setError(cause);
      } finally {
        setSubmitted(null);
        inFlight.current = false;
        setPending(false);
      }
      return;
    }
    if (
      inFlight.current ||
      locked ||
      ended ||
      (!text.trim() && !hasIngredients)
    )
      return;
    if (anonymous && stage !== "character" && stage !== "review") {
      onRequireAccount?.();
      return;
    }
    if (anonymous && anonymousUsed) {
      onRequireAccount?.();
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
      setForceInlineHumanCheck(true);
      setPendingDirectSend(text);
      return;
    }
    const selectedTagLabels: string[] = hasIngredients
      ? creationTraitIds.flatMap((id) => {
          const label = ALL_AGENT_CREATION_TRAITS.find(
            (trait) => trait.id === id,
          )?.label;
          return label ? [label] : [];
        })
      : [];
    const ingredientLabels = selectedTagLabels.join(", ");
    const trimmedText = text.trim();
    const submittedMessage: CharacterConversationMessage = {
      role: "user",
      text: trimmedText,
      ...(selectedTagLabels.length ? { tags: selectedTagLabels } : {}),
    };
    const request = hasIngredients
      ? `${trimmedText || (ingredientMode === "appearance" ? "Describe their appearance using these visual ingredients." : "Create a character from these ingredients.")}\nSelected character ingredients: ${ingredientLabels}`
      : text;
    const originalInput = text || input;
    let succeeded = false;
    setSubmitted(submittedMessage);
    setInput("");
    setPendingDirectSend(null);
    inFlight.current = true;
    setPending(true);
    setError(null);
    setPoolBusy(false);
    try {
      if (anonymous && onAnonymousMessage) {
        const turn = await onAnonymousMessage(request, effectiveTurnstileToken, {
          history: messages.length
            ? visibleMessages.slice(-6).map(formatMessageForHistory)
            : [],
          draft: profile,
        });
        if (turn.hasCharacter) setStage("review");
        setMessages((current) => [
          ...(current.length ? current : [openingMessage]),
          submittedMessage,
          { role: "assistant", text: turn.reply },
        ]);
        onCreationTraitIdsChange?.([]);
        succeeded = true;
        setSections([]);
        return;
      }
      const result = await apiFetch<unknown>(
        "/api/agent-profiles/creation-assistant",
        {
          method: "POST",
          body: JSON.stringify({
            stage,
            message: request,
            history: visibleMessages.slice(-24).map(formatMessageForHistory),
            sections,
            draft: profile,
          }),
          signal: AbortSignal.timeout(60_000),
        },
      );
      const turn = decodeCreationTurn(JSON.stringify(result), stage);
      const { command } = turn;
      let reply: string;
      if (command === "end_abuse" || command === "end_fatigue") {
        setEnded(true);
        reply =
          command === "end_abuse"
            ? "I’m ending this conversation here. Your draft is still available in Advanced create."
            : "We seem to be going in circles, so I’m going to stop here. Your draft is still available in Advanced create.";
      } else if (command === "accept_character") {
        reply = advanceAfterApproval();
      } else if (command === "revise_character") {
        const edit: CharacterEditCommand =
          hasCharacter && !sections.length
            ? await apiFetch<CharacterEditCommand>(
                "/api/agent-profiles/edit-assistant",
                {
                  method: "POST",
                  body: JSON.stringify({
                    context: { ...profile, hasFullBody: hasImage },
                    message: request,
                    history: visibleMessages
                      .slice(-24)
                      .map(formatMessageForHistory),
                  }),
                  signal: AbortSignal.timeout(60_000),
                },
              )
            : { tool: "update_character", fields: sections, generateImages: false };
        if (edit.tool === "clarify") reply = edit.message;
        else if (edit.tool === "update_visuals") {
          if (!(await onAppearance(request, hasImage ? "edit" : "create"))) return;
          setStage("portrait");
          reply = replies.portrait;
        } else {
          if (!(await onGenerate(request, edit.fields, edit.generateImages))) return;
          setStage("review");
          reply = replies.review;
        }
      } else if (
        command === "generate_appearance" ||
        command === "revise_appearance"
      ) {
        if (
          !(await onAppearance(
            request,
            command === "revise_appearance" ? "edit" : "create",
          ))
        )
          return;
        setStage("portrait");
        reply = replies.portrait;
      } else {
        reply = turn.reply;
      }
      setMessages((current) => [
        ...(current.length ? current : [openingMessage]),
        submittedMessage,
        { role: "assistant", text: reply },
      ]);
      onCreationTraitIdsChange?.([]);
      succeeded = true;
      setSections([]);
    } catch (cause) {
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
      if (!succeeded) setInput((current) => current || originalInput);
      setSubmitted(null);
      inFlight.current = false;
      setPending(false);
    }
  }

  useEffect(() => {
    if (pendingDirectSend === null || locked || ended || inFlight.current) return;
    if (inlineHumanProof) {
      const queued = pendingDirectSend;
      setPendingDirectSend(null);
      void send(queued, { turnstileToken: inlineHumanProof });
      return;
    }
    if (inlineHumanState === "error" || inlineHumanState === "unavailable") {
      setPendingDirectSend(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- send reads current render closures intentionally
  }, [pendingDirectSend, inlineHumanProof, inlineHumanState, locked, ended]);

  useEffect(() => {
    if (!autoSendRequest || locked || ended || inFlight.current) return;
    if (autoSentIds.current.has(autoSendRequest.id)) return;
    autoSentIds.current.add(autoSendRequest.id);
    onAutoSendConsumed?.(autoSendRequest.id);
    if (anonymous && anonymousUsed) {
      setInput(autoSendRequest.text);
      onRequireAccount?.();
      return;
    }
    if (
      anonymous &&
      Boolean(siteKey) &&
      !humanSessionValid &&
      !autoSendRequest.turnstileToken &&
      !inlineHumanProof
    ) {
      setInput(autoSendRequest.text);
      setForceInlineHumanCheck(true);
      setPendingDirectSend(autoSendRequest.text);
      return;
    }
    void send(autoSendRequest.text, {
      turnstileToken: autoSendRequest.turnstileToken || inlineHumanProof || undefined,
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
  return (
    <>
      <div className="agent-creation-stage relative mx-auto flex min-h-[20rem] w-full max-w-6xl flex-1 flex-col px-4 sm:px-8">
        <section
          aria-label="Character fixtures"
          className={`agent-creation-visual relative z-10 mx-auto w-full ${hasCharacter ? "agent-creation-visual-filled" : "agent-creation-visual-empty"}`}
        >
          {!hasCharacter ? (
            <div className="agent-creation-empty mx-auto flex h-full w-full max-w-3xl flex-col items-center justify-center py-4 text-center">
              <div data-updating={working || undefined} className="agent-creation-empty-mark flex size-36 items-center justify-center rounded-full border border-amber-200/30 bg-[#100d18]/60 shadow-[0_0_90px_rgba(211,164,80,0.16)] sm:size-48">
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
            <div className="agent-creation-summary mx-auto flex w-full max-w-5xl items-start gap-4 p-3">
              <div className="agent-creation-fixture-grid grid min-w-0 flex-1 grid-cols-2 gap-2 sm:grid-cols-3">
                {(Object.keys(labels) as CharacterSection[]).map((section) =>
                  section === "gender" && onGenderChange ? (
                    <AgentGenderControl
                      key={section}
                      value={profile.gender}
                      onChange={onGenderChange}
                      disabled={locked}
                      updating={updatingFields.includes(section)}
                    />
                  ) : (
                    <GuidedCharacterField
                      key={section}
                      section={section}
                      label={labels[section]}
                      value={profile[section]}
                      disabled={locked}
                      aiDisabled={locked || ended}
                      selected={sections.includes(section)}
                      updating={updatingFields.includes(section)}
                      onRefine={() => selectSection(section)}
                      onApply={onIdentityChange && (section === "name" || section === "personaKey")
                        ? value => onIdentityChange(section, value)
                        : undefined}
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
          hidden={!messages.length && !working && !editing}
        >
          <div className="agent-creation-message-stack ph-no-capture space-y-2 px-1 pb-3 pt-4" data-analytics-mask>
            {visibleMessages.map((message, index) =>
              !editing && index === 0 && message.text === replies.character && (submitted !== null || messages.length > 0) ? null : (
                <CreationMessageBubble
                  key={`${index}-${message.text}-${message.tags?.join(",") ?? ""}`}
                  message={message}
                />
              ),
            )}
            {submitted !== null && <CreationMessageBubble message={submitted} />}
            {working && (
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
      <footer className="agent-creation-dock relative z-10 shrink-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2 sm:px-8">
        <div className="mx-auto w-full max-w-3xl space-y-3">
          {stage === "review" && !editing && !ended && !working && (
            <button
              type="button"
              disabled={locked}
              onClick={approveCharacter}
              className="influence-button-primary min-h-11 rounded-lg px-4 text-sm"
            >
              {onPrepareVisualReveal ? "Looks good — choose their look →" : "Continue"}
            </button>
          )}
          {isActTwoVisualPick && !ended && (
            <button
              type="button"
              disabled={locked}
              onClick={() => void send()}
              className="influence-button-primary min-h-11 rounded-lg px-5 text-sm font-medium"
            >
              {visualPrepassBusy
                ? `Preparing ${profile.name.trim() || "your character"}…`
                : `Bring ${profile.name.trim() || "your character"} to life →`}
            </button>
          )}
          {!onIssue && error && (
            <AgentIssueNotice
              issue={error}
              onAction={
                error.recovery === "sign_in" ? onRequireAccount : undefined
              }
            />
          )}
          {anonymous && poolBusy && (
            <div className="flex items-center gap-4 text-sm">
              <button
                type="button"
                onClick={onRequireAccount}
                className="influence-button-primary min-h-11 rounded-lg px-4"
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
                className="min-h-11 text-amber-100/80"
              >
                Try again later
              </button>
            </div>
          )}
          {!working && !!sections.length && (
            <div
              className={styles.refineContext}
              aria-label="Selected sections"
            >
              {sections.map((section) => (
                <div key={`${section}-${selectionVersion}`}>
                  <details open={profile[section].length < 260} className={section !== "name" && section !== "personaKey" && section !== "gender" ? "ph-no-capture" : undefined}>
                    <summary>{labels[section]}</summary>
                    <p data-analytics-mask={section !== "name" && section !== "personaKey" && section !== "gender" ? "" : undefined}>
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
                    disabled={locked}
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
          {!ended && showIngredients && onCreationTraitIdsChange && (
            <div className="agent-creation-ingredients rounded-xl p-3 sm:p-4">
              <AgentCreationIngredients
                key={ingredientMode}
                mode={ingredientMode}
                selected={submitted !== null ? [] : creationTraitIds}
                onChange={onCreationTraitIdsChange}
                disabled={locked}
              />
            </div>
          )}
          {!ended && (
            <label
              htmlFor="agent-creation-message"
              className="block text-xs font-medium uppercase tracking-[.14em] text-amber-100/80"
            >
              {sections.length ? "Describe the change" : "Your response"}
            </label>
          )}
          {anonymous && !isActTwoVisualPick && (
            <p className="text-xs leading-5 text-white/60">
              {anonymousUsed
                ? hasCharacter
                  ? "Your 3 free text turns are complete. Choose their look to create an account and generate their portrait."
                  : "Your 3 free messages are complete. Create a free account to keep shaping your character and generate their image."
                : effectiveAnonymousRemaining === 3
                  ? "Try up to 3 free House messages. Start with a character idea or a question about the game."
                  : `${effectiveAnonymousRemaining} free ${effectiveAnonymousRemaining === 1 ? "refinement" : "refinements"} left before sign-up.`}
            </p>
          )}
          {anonymous && anonymousUsed && !poolBusy && !isActTwoVisualPick && !hasCharacter && (
            <button
              type="button"
              onClick={onRequireAccount}
              className="min-h-11 text-sm text-amber-100"
            >
              Continue with a free account <span aria-hidden="true">↗</span>
            </button>
          )}
          {showInlineHumanCheck && (
            <AnonymousHumanCheck
              variant="creator"
              resetKey={humanCheckResetKey}
              promptNotice={
                pendingDirectSend !== null && inlineHumanState !== "warming"
                  ? "Complete the quick human check to send your message."
                  : undefined
              }
              onProofChange={setInlineHumanProof}
              onStateChange={setInlineHumanState}
            />
          )}
          {!ended && (
            <div className="relative">
              <textarea
                id="agent-creation-message"
                data-updating={composerBusy || undefined}
                disabled={composerBusy}
                aria-busy={composerBusy || undefined}
                ref={composer}
                aria-label="Message the character assistant"
                placeholder={
                  composerBusy
                    ? "Generating…"
                    : sections.length
                      ? `What would you like to change about ${sections.map((section) => labels[section].toLowerCase()).join(" and ")}…`
                      : isActTwoVisualPick
                        ? "Optional: add a sentence about their outfit, vibe, or signature detail…"
                        : stage === "appearance" || stage === "portrait"
                          ? "Describe their look…"
                          : "Tell me about your character…"
                }
                value={composerBusy ? "" : input}
                maxLength={1400}
                onInput={(event) => setInput(event.currentTarget.value)}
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
                rows={2}
                className="influence-field agent-creation-composer max-h-32 min-h-20 w-full resize-none rounded-2xl py-3 pl-4 pr-14 text-base"
              />
              <button
                type="button"
                aria-label={working ? "Assistant working" : "Send"}
                aria-busy={working}
                disabled={locked || (!isActTwoVisualPick && !input.trim() && !hasIngredients)}
                onClick={() => void send()}
                className={`group absolute bottom-2 right-2 flex size-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300 ${working ? "" : "disabled:opacity-35"}`}
              >
                <span className="flex size-8 items-center justify-center rounded-full bg-violet-400 text-[#11111b] transition-colors group-hover:bg-violet-300">
                  {working ? (
                    <span
                      aria-hidden="true"
                      className="size-4 animate-spin rounded-full border-2 border-current/25 border-t-current motion-reduce:animate-none"
                    />
                  ) : (
                    <svg
                      aria-hidden="true"
                      width="18"
                      height="18"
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
          )}

          {hasImage && headRequired && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={locked}
                onClick={onHeadshot}
                className="influence-button-primary min-h-11 rounded-lg px-3 text-sm"
              >
                Confirm
              </button>
            </div>
          )}
          {preferences}
          {composerNotice}
        </div>
      </footer>
    </>
  );
}
