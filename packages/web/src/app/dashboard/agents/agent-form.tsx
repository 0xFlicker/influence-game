"use client";

import {
  CampaignIdeaHandoff,
  type ResolvedCampaignIdea,
} from "@/components/campaigns/campaign-idea-handoff";
import { clearCampaignIdea } from "@/components/campaigns/season-one-entry";
import {
  OnboardingSignupGate,
  type VisualPrepassStatus,
} from "@/components/onboarding-signup-gate";
import { ContestantRevealStage } from "@/components/onboarding/contestant-reveal-stage";
import { observeCharacterReferenceJob } from "./character-reference-stream";
import {
  AgentGenerations,
  useAgentGenerations,
  type AgentGeneration,
} from "./agent-generations";
import { captureProductEvent } from "@/lib/product-analytics";
import { agentModelLabel } from "@/components/agent-model-label";
import { getPersonaLabel, PERSONAS } from "@/lib/personas";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { AgentVoicePicker } from "./voice-audition-picker";

import { ArchetypePicker } from "./archetype-picker";
import { ModelPreferencePicker } from "@/components/model-preference-picker";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import { defaultWerewolfStrategy } from "@influence/engine/werewolf/strategy";

import {
  CHARACTER_FIELDS,
  characterEditFields,
  type CharacterEditCommand,
  type CharacterField,
} from "@influence/engine/agent-creation-assistant";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AGENT_PROFILE_LIMITS } from "@influence/engine/agent-profile-contract";
import { portraitHeadRectangle } from "@influence/engine/character-portrait";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import {
  apiFetch,
  AGENT_GENDER_OPTIONS,
  ApiError,
  generatePersonality,
  generateAnonymousCharacter,
  generateAnonymousVisualDesign,
  getAnonymousCharacterUsage,
  runAgentCreationTurn,
  type AgentGender,
  type CharacterImageDraft,
  type AgentProfileWriteParams,
  type GeneratePersonalityParams,
  type GeneratePersonalityResult,
  type PersonaKey,
  type SavedAgent,
} from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useAuthenticatedPublicIdentity } from "@/app/providers";
import { CharacterPortraitEditor } from "./character-portrait-editor";
import { GrowingTextarea } from "./growing-textarea";
import { StrategyDiff } from "./strategy-diff";
import styles from "./agent-workspace.module.css";
import {
  AgentIssueNotice,
  useAgentIssue,
  type AgentIssue,
} from "./agent-issue";
import { AgentWorkspacePanel } from "./agent-workspace-panel";
import { AgentOperationActivity } from "./agent-operation-activity";
import { CharacterFormation } from "./character-formation";
import {
  AgentCreationChat,
  type CharacterChatProfile,
  type CharacterSection,
  type CharacterConversation,
} from "./agent-creation-chat";
import {
  AGENT_EDITOR_DRAFT_VERSION,
  agentEditRequestKey,
  clearPendingPostAuthAction,
  findAgentDrafts,
  isAgentEditorDraft,
  readEditorStorage,
  readPendingPostAuthAction,
  removeEditorStorage,
  writeEditorStorage,
  writePendingPostAuthAction,
  type PendingPostAuthAction,
} from "./agent-editor-storage";

const DRAFT_VERSION = AGENT_EDITOR_DRAFT_VERSION;
const GENERATION_TIMEOUT_MS = 5 * 60 * 1000;

function referenceConnectionLost(error: unknown) {
  return error instanceof TypeError ||
    (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) ||
    (error instanceof ApiError && [500, 502, 503, 504].includes(error.status));
}

function reviewFieldValue(
  field: string,
  value: string | null | undefined,
  empty: string,
) {
  if (!value) return empty;
  if (field === "personaKey") return getPersonaLabel(value as PersonaKey);
  if (field === "gender")
    return AGENT_GENDER_OPTIONS.find(option => option.value === value)?.label ?? value;
  return value;
}

export interface StrategyComparison {
  field?: "strategyStyle" | "werewolfStrategyStyle";
  baseline: string;
  initialWorking: string;
  baselineLabel: string;
  requireChange?: boolean;
}

interface AgentFormProps {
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
    context: { creationRequestId: string },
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

function hasSuggestedPortrait(
  candidate: CharacterImageDraft | null | undefined,
): candidate is CharacterImageDraft {
  return Boolean(
    candidate?.avatarUrl
    && candidate.headSuggestion?.sourceUrl === candidate.fullBodyReferenceUrl
    && candidate.portraitCrop?.sourceUrl === candidate.fullBodyReferenceUrl
    && portraitHeadRectangle(candidate.headSuggestion, candidate.portraitCrop),
  );
}

function selectArtwork(result: CharacterImageDraft, current: EditorSnapshot, useSuggested: boolean): EditorSnapshot {
  return {
    ...current,
    fullBodyReferenceUrl: result.fullBodyReferenceUrl,
    headPosition: useSuggested ? result.headSuggestion ?? null : null,
    headSuggestion: result.headSuggestion ?? null,
    explicitAvatarUrl: result.avatarUrl
      ?? (useSuggested ? result.fullBodyReferenceUrl : current.explicitAvatarUrl),
    portraitCrop: result.portraitCrop ?? null,
  };
}

interface StoredEditorDraft {
  guided?: boolean;
  conversation?: CharacterConversation;
  version: 4;
  baseContentRevisionId?: string | null;
  candidateImage?: CharacterImageDraft | null;
  referenceRequest?: Record<string, unknown> | null;
  generationDeadline?: number | null;
  uploadPending?: boolean;
  unfinishedReplacement?: boolean;
  submission?: { id: string; fingerprint: string };
  savedAt: string;
  base: EditorSnapshot;
  current: EditorSnapshot;
  creationRequestId: string;
}

const imageFields = [
  "fullBodyReferenceUrl",
  "explicitAvatarUrl",
  "portraitCrop",
  "headPosition",
  "headSuggestion",
] as const;
type DraftConflict = keyof EditorSnapshot | "images";
export function mergeAgentDraft(
  base: EditorSnapshot,
  local: EditorSnapshot,
  remote: EditorSnapshot,
) {
  const merged = { ...remote },
    conflicts: DraftConflict[] = [];
  const equal = (a: unknown, b: unknown) =>
    JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const key of Object.keys(local) as (keyof EditorSnapshot)[]) {
    if ((imageFields as readonly string[]).includes(key)) continue;
    if (equal(local[key], base[key])) continue;
    Object.assign(merged, { [key]: local[key] });
    if (!equal(remote[key], base[key]) && !equal(remote[key], local[key]))
      conflicts.push(key);
  }
  const images = (snapshot: EditorSnapshot) =>
    imageFields.map((key) => snapshot[key] ?? null);
  if (!equal(images(local), images(base))) {
    for (const key of imageFields) Object.assign(merged, { [key]: local[key] });
    if (
      !equal(images(remote), images(base)) &&
      !equal(images(remote), images(local))
    )
      conflicts.push("images");
  }
  return { merged, conflicts };
}

function canonicalDraft(draft: StoredEditorDraft): string {
  return JSON.stringify({ ...draft, savedAt: "" }, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : value,
  );
}

function createRequestId(): string {
  const browserCrypto =
    typeof globalThis.crypto === "undefined"
      ? undefined
      : (globalThis.crypto as unknown as {
          randomUUID?: () => string;
          getRandomValues?: (values: Uint8Array) => Uint8Array;
        });
  if (browserCrypto?.randomUUID) return browserCrypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (browserCrypto?.getRandomValues) browserCrypto.getRandomValues(bytes);
  else
    bytes.forEach((_, index) => {
      bytes[index] = Math.floor(Math.random() * 256);
    });
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sameSnapshot(left: EditorSnapshot, right: EditorSnapshot): boolean {
  return (
    (left.voiceId ?? null) === (right.voiceId ?? null) &&
    JSON.stringify(left.modelPreference ?? "default") ===
      JSON.stringify(right.modelPreference ?? "default") &&
    left.name === right.name &&
    (left.visualDesign ?? null) === (right.visualDesign ?? null) &&
    JSON.stringify(left.headPosition ?? null) ===
      JSON.stringify(right.headPosition ?? null) &&
    JSON.stringify(left.headSuggestion ?? null) ===
      JSON.stringify(right.headSuggestion ?? null) &&
    JSON.stringify(left.portraitCrop ?? null) ===
      JSON.stringify(right.portraitCrop ?? null) &&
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

function normalizedStrategy(value: string): string {
  return value.trim();
}

function parseStoredDraft(value: string | null): StoredEditorDraft | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isAgentEditorDraft(parsed) ? (parsed as StoredEditorDraft) : null;
  } catch {
    return null;
  }
}

export function AgentForm({
  publicPreview = false,
  guided: initialGuided = false,
  onAdvanced,
  onAssistant,
  initial,
  profileRequest = false,
  strategyComparison,
  showLiveChanges = false,
  draftScope,
  onSubmit,
  onCancel,
  imageRequest,
  ideaRequest,
  submitLabel,
  entryArtwork,
}: AgentFormProps) {
  const [guided, setGuided] = useState(initialGuided);
  const [editProfile, setEditProfile] = useState(false);
  const focusedEntry = Boolean(entryArtwork && !editProfile);
  const [activityOpen, setActivityOpen] = useState(false);
  const [conversation, setConversation] = useState<CharacterConversation>();
  const [conversationKey, setConversationKey] = useState(0);
  const [pendingAutoSend, setPendingAutoSend] = useState<{
    id: string;
    text: string;
    turnstileToken?: string;
  } | null>(null);
  const [advancedSection, setAdvancedSection] = useState<
    "character" | "strategy" | "appearance"
  >("character");
  const referenceEpoch = useRef(0);
  const formMountedRef = useRef(true);
  const reviewRef = useRef<HTMLElement>(null);
  const [guidedScope, setGuidedScope] = useState<
    { section: CharacterSection } | undefined
  >();
  const {
    account,
    ready: authReady,
    authenticated,
    openCreateAccount,
  } = useAuth();
  const anonymous = publicPreview && !authenticated;
  const [anonymousUsed, setAnonymousUsed] = useState(false);
  const [anonymousRemaining, setAnonymousRemaining] = useState(3);
  const [humanSessionValid, setHumanSessionValid] = useState(false);
  const [anonymousUsageReady, setAnonymousUsageReady] = useState(!anonymous);
  const isEditing = Boolean(initial);
  const initialPendingPostAuthRef = useRef<
    PendingPostAuthAction | null | undefined
  >(undefined);
  if (initialPendingPostAuthRef.current === undefined) {
    initialPendingPostAuthRef.current =
      !isEditing && publicPreview && typeof window !== "undefined"
        ? readPendingPostAuthAction(draftScope)
        : null;
  }
  const initialPendingPostAuth = initialPendingPostAuthRef.current;
  const [onboardingSignupOpen, setOnboardingSignupOpen] = useState(false);
  const publicIdentity = useAuthenticatedPublicIdentity();
  const revealStagePaused =
    publicIdentity?.publicIdentityOnboarding.state === "required";
  const [revealStageOpen, setRevealStageOpen] = useState(
    () =>
      authenticated &&
      !isEditing &&
      initialPendingPostAuth?.kind === "visual_reveal",
  );
  const [visualPrepassStatus, setVisualPrepassStatus] =
    useState<VisualPrepassStatus>(
      initialPendingPostAuth?.kind === "visual_reveal" &&
        initialPendingPostAuth.visualDesign
        ? "ready"
        : "idle",
    );
  const [visualPrepassError, setVisualPrepassError] = useState<string | null>(
    null,
  );
  const pendingVisualPrepassRef = useRef<Promise<string | null> | null>(
    initialPendingPostAuth?.kind === "visual_reveal" &&
      initialPendingPostAuth.visualDesign
      ? Promise.resolve(initialPendingPostAuth.visualDesign)
      : null,
  );
  const pendingVisualInputsRef = useRef<{
    creationTraitIds: AgentCreationTraitId[];
    visualNote: string;
  } | null>(
    initialPendingPostAuth?.kind === "visual_reveal" &&
      !initialPendingPostAuth.visualDesign
      ? {
          creationTraitIds:
            initialPendingPostAuth.creationTraitIds as AgentCreationTraitId[],
          visualNote: initialPendingPostAuth.visualNote,
        }
      : null,
  );
  const preservePendingCreationRef = useRef(Boolean(initialPendingPostAuth));
  const pendingRevealAfterAuthRef = useRef(
    initialPendingPostAuth?.kind === "visual_reveal",
  );
  const pendingChatSendAfterAuthRef = useRef<
    Extract<PendingPostAuthAction, { kind: "chat_send" }> | null
  >(
    initialPendingPostAuth?.kind === "chat_send"
      ? initialPendingPostAuth
      : null,
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [draftOwner, setDraftOwner] = useState<string | null>(
    account?.id ?? null,
  );
  const boundAccount = useRef(account?.id ?? null),
    activeAccount = useRef(account?.id ?? null);
  activeAccount.current = account?.id ?? null;
  if (authenticated && !boundAccount.current)
    boundAccount.current = account?.id ?? null;
  const recoveredAnonymousDraft = useRef(false);
  useEffect(() => {
    if (authReady && !draftOwner)
      setDraftOwner(account?.id ?? (publicPreview ? "anonymous" : null));
  }, [account?.id, authReady, draftOwner, publicPreview]);
  useEffect(() => {
    if (!anonymous) {
      setAnonymousUsageReady(true);
      return;
    }
    if (!authReady) return;
    let active = true;
    setAnonymousUsageReady(false);
    getAnonymousCharacterUsage()
      .then((result) => {
        if (active) {
          setAnonymousUsed(result.used);
          setAnonymousRemaining(result.remaining ?? (result.used ? 0 : 3));
          setHumanSessionValid(Boolean(result.humanSessionValid));
          setAnonymousUsageReady(true);
        }
      })
      .catch((error: unknown) => {
        console.error("[creator] Could not read preview allowance", error);
        // Admission is always checked by the POST, even if this status read fails.
        if (active) setAnonymousUsageReady(true);
      });
    return () => {
      active = false;
    };
  }, [anonymous, authReady]);
  const comparingWerewolf =
    strategyComparison?.field === "werewolfStrategyStyle";
  const showWerewolfComparison =
    showLiveChanges &&
    Boolean(strategyComparison?.requireChange) &&
    comparingWerewolf;
  const showStrategyComparison =
    showLiveChanges &&
    Boolean(strategyComparison?.requireChange) &&
    !comparingWerewolf;
  const initialStrategy =
    (!comparingWerewolf ? strategyComparison?.initialWorking : undefined) ??
    initial?.strategyStyle ??
    "";
  const initialWerewolfStrategy =
    (comparingWerewolf ? strategyComparison?.initialWorking : undefined) ??
    initial?.werewolfStrategyStyle ??
    "";
  const initialPersona = initial ? initial.personaKey : "strategic";
  const initialSnapshot = useMemo<EditorSnapshot>(
    () => ({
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
    }),
    [initial, initialPersona, initialStrategy, initialWerewolfStrategy],
  );

  const [voiceId, setVoiceId] = useState<string | null>(
    initialSnapshot.voiceId ?? null,
  );
  const [reviewOpen, setReviewOpen] = useState(false);
  const [referenceStage, setReferenceStage] = useState("image");
  const [referenceStartedAt, setReferenceStartedAt] = useState<string | null>(
    null,
  );
  const [candidateImage, setCandidateImage] =
    useState<CharacterImageDraft | null>(null);
  const [visualDesign, setVisualDesign] = useState(
    initialSnapshot.visualDesign,
  );
  const [headPosition, setHeadPosition] = useState(
    initialSnapshot.headPosition,
  );
  const [headSuggestion, setHeadSuggestion] = useState(
    initialSnapshot.headSuggestion,
  );
  const [portraitCrop, setPortraitCrop] = useState(
    initialSnapshot.portraitCrop,
  );
  const [name, setName] = useState(initialSnapshot.name);
  const [backstory, setBackstory] = useState(initialSnapshot.backstory);
  const [personality, setPersonality] = useState(initialSnapshot.personality);
  const [modelPreference, setModelPreference] = useState<ModelPreference>(
    initialSnapshot.modelPreference ?? "default",
  );
  const [acceptedMaxFrontierAnchor, setAcceptedMaxFrontierAnchor] = useState<
    number | undefined
  >(undefined);
  const [modelAuthorizationTouched, setModelAuthorizationTouched] =
    useState(false);
  const [strategyStyle, setStrategyStyle] = useState(
    initialSnapshot.strategyStyle,
  );
  const [werewolfStrategyStyle, setWerewolfStrategyStyle] = useState(
    initialSnapshot.werewolfStrategyStyle,
  );
  const [performanceInstructions, setPerformanceInstructions] = useState(
    initialSnapshot.performanceInstructions,
  );
  const [fullBodyReferenceUrl, setFullBodyReferenceUrl] = useState(
    initialSnapshot.fullBodyReferenceUrl,
  );
  const [referenceBusy, setReferenceBusy] = useState(false);
  const [referenceChecking, setReferenceChecking] = useState(false);
  const [cancellingImage, setCancellingImage] = useState(false);
  const [referenceError, setReferenceError] = useAgentIssue("artwork");
  const referenceRequest = useRef<{
    agentId?: string;
    draftScope: string;
    operation: "create" | "edit";
    requestId: string;
    name: string;
    personaKey: string;
    avatarUrl: string | null;
    fullBodyReferenceUrl: string | null;
    performanceInstructions: string;
    visualDesign: string;
  } | null>(null);
  const [portraitEditor, setPortraitEditor] = useState<{
    sourceUrl: string;
    continueToSubmission?: boolean;
    submitDirectlyOnApply?: boolean;
  } | null>(null);
  function openPortrait(sourceUrl: string | null | undefined) {
    if (sourceUrl) setPortraitEditor({ sourceUrl });
  }
  const [personaKey, setPersonaKey] = useState<PersonaKey | null>(
    initialSnapshot.personaKey,
  );
  const [gender, setGender] = useState<AgentGender | "">(
    initialSnapshot.gender,
  );
  const [explicitAvatarUrl, setExplicitAvatarUrl] = useState<
    string | undefined
  >(initialSnapshot.explicitAvatarUrl);
  const [baseContentRevisionId, setBaseContentRevisionId] = useState(
    initial?.latestContentRevisionId ?? initial?.contentRevisionId ?? null,
  );
  const [creationRequestId, setCreationRequestId] = useState(createRequestId);
  const [profileGenerating, setProfileGenerating] = useState(false);
  const [generatingFields, setGeneratingFields] = useState<CharacterField[]>([]);
  const updatingFields = profileGenerating ? generatingFields : [];
  function textActivity(field: CharacterField) {
    const active = updatingFields.includes(field);
    return { "data-updating": active || undefined, "aria-busy": active };
  }
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string>
  >({});
  const [saveError, setSaveError] = useAgentIssue("save");
  const [aiError, setAiError] = useAgentIssue("assistant");
  const [assistantNote, setAssistantNote] = useState<string | null>(null);
  const [changeRequest, setChangeRequest] = useState("");
  const profileRequestChecked = useRef(false);
  const [profileRequestBlocked, setProfileRequestBlocked] = useState(false);
  const [creationTraitIds, setCreationTraitIds] = useState<
    AgentCreationTraitId[]
  >([]);
  const [editHistory, setEditHistory] = useState<string[]>([]);
  const [allowAIChoose, setAllowAIChoose] = useState(!initial?.personaKey);
  const [pendingRestore, setPendingRestore] =
    useState<StoredEditorDraft | null>(null);
  const [restoreConflict, setRestoreConflict] = useState(false);
  const [restoreAlternatives, setRestoreAlternatives] = useState<{
    tab: StoredEditorDraft;
    account: StoredEditorDraft;
  } | null>(null);
  const [unreadableDraft, setUnreadableDraft] = useState(false);
  const [draftConflicts, setDraftConflicts] = useState<DraftConflict[]>([]);
  const [draftReady, setDraftReady] = useState(false);
  const [draftPersisted, setDraftPersisted] = useState(false);
  const [draftStorageError, setDraftStorageError] = useAgentIssue("draft");
  const discardInFlight = useRef(false);
  const [discarding, setDiscarding] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [chatCancelNonce, setChatCancelNonce] = useState(0);
  const discardDialog = useRef<HTMLElement>(null);
  useEffect(() => {
    formMountedRef.current = true;
    return () => {
      formMountedRef.current = false;
      generationEpoch.current += 1;
      referenceEpoch.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!confirmDiscard) return;
    const previous = document.activeElement;
    discardDialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [confirmDiscard]);
  const generationEpoch = useRef(0);
  const submission = useRef<{ id: string; fingerprint: string } | undefined>(
    undefined,
  );
  const [generationDeadline, setGenerationDeadline] = useState<number | null>(
    null,
  );
  const [unfinishedReplacement, setUnfinishedReplacement] = useState(false);
  const [generationNotice, setGenerationNotice] = useAgentIssue("assistant");
  const [referencePreviewUrl, setReferencePreviewUrl] = useState<string | null>(null);
  const [awaitingPortraitFinalize, setAwaitingPortraitFinalize] = useState(false);
  const referenceStreamAbortRef = useRef<AbortController | null>(null);
  const pendingReferencePromiseRef = useRef<Promise<CharacterImageDraft | null> | null>(null);
  const generationBusy = profileGenerating || referenceBusy;
  useEffect(
    () => () => {
      generationEpoch.current += 1;
      referenceEpoch.current += 1;
      referenceStreamAbortRef.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!reviewOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    reviewRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, [reviewOpen]);

  function beginGeneration() {
    const epoch = ++generationEpoch.current;
    setGenerationDeadline(Date.now() + GENERATION_TIMEOUT_MS);
    setGenerationNotice(null);
    return epoch;
  }

  const avatarUrl = explicitAvatarUrl;
  const currentSnapshot: EditorSnapshot = useMemo(
    () => ({
      modelPreference,
      voiceId,
      visualDesign,
      portraitCrop,
      headPosition,
      headSuggestion,
      name,
      backstory,
      personality,
      strategyStyle,
      werewolfStrategyStyle,
      performanceInstructions,
      fullBodyReferenceUrl,
      personaKey,
      gender,
      explicitAvatarUrl,
    }),
    [
      voiceId,
      modelPreference,
      visualDesign,
      portraitCrop,
      headPosition,
      headSuggestion,
      backstory,
      explicitAvatarUrl,
      gender,
      name,
      personaKey,
      personality,
      strategyStyle,
      werewolfStrategyStyle,
      performanceInstructions,
      fullBodyReferenceUrl,
    ],
  );
  const latestSnapshotRef = useRef(currentSnapshot);
  latestSnapshotRef.current = currentSnapshot;
  const latestConversationRef = useRef(conversation);
  latestConversationRef.current = conversation;
  const latestInitialGuidedRef = useRef(initialGuided);
  latestInitialGuidedRef.current = initialGuided;
  const dirty =
    !sameSnapshot(currentSnapshot, initialSnapshot) ||
    modelAuthorizationTouched;
  useEffect(() => {
    if (reviewOpen && !dirty) setReviewOpen(false);
  }, [reviewOpen, dirty]);
  const anonymousDraftKey = `influence:agent-editor:${DRAFT_VERSION}:anonymous:${draftScope}`;
  const draftStorageKey = draftOwner
    ? `influence:agent-editor:${DRAFT_VERSION}:${draftOwner}:${draftScope}`
    : null;

  const [remoteReadyOwner, setRemoteReadyOwner] = useState<string | null>(null);
  const remoteReady =
    !authenticated || (Boolean(draftOwner) && remoteReadyOwner === draftOwner);
  const [draftReadVersion, setDraftReadVersion] = useState(0);
  const draftRecovering = authenticated && !remoteReady;
  const generations = useAgentGenerations();
  const imageGenerationBlocked =
    !generations.error && generations.rows.some((row) => row.blocksGeneration);

  useEffect(() => {
    if (
      revealStageOpen &&
      imageGenerationBlocked &&
      !candidateImage &&
      !referenceBusy &&
      !referenceRequest.current
    ) {
      setRevealStageOpen(false);
    }
  }, [revealStageOpen, imageGenerationBlocked, candidateImage, referenceBusy]);

  const remoteVersion = useRef<string | null>(null);
  const remoteBlocked = useRef(false);
  const remoteWrites = useRef<Promise<void>>(Promise.resolve());
  const remotePath =
    "/api/agent-profiles/drafts/" + encodeURIComponent(draftScope);
  useEffect(() => {
    if (!authenticated || !draftOwner) {
      setRemoteReadyOwner(null);
      return;
    }
    let active = true;
    const controller = new AbortController();
    setRemoteReadyOwner(null);
    remoteVersion.current = null;
    remoteBlocked.current = false;
    void apiFetch<{ version: string; document: StoredEditorDraft } | null>(
      remotePath,
      { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]) },
    )
      .then((result) => {
        if (!active) return;
        remoteVersion.current = result?.version ?? null;
        if (preservePendingCreationRef.current) {
          // Existing-account sign-in during active creation: stay with the newly
          // created character instead of restoring or prompting for a stale DB draft.
          setRemoteReadyOwner(draftOwner);
          return;
        }
        if (result) {
          if (isAgentEditorDraft(result.document)) {
            const tabRead = draftStorageKey
              ? readEditorStorage(draftStorageKey)
              : null;
            const previewRead =
              !tabRead?.value && recoveredAnonymousDraft.current
                ? readEditorStorage(anonymousDraftKey)
                : null;
            const tab = parseStoredDraft(
              (tabRead?.ok ? tabRead.value : null) ??
                (previewRead?.ok ? previewRead.value : null),
            );
            if (tab && canonicalDraft(tab) !== canonicalDraft(result.document))
              setRestoreAlternatives({ tab, account: result.document });
            setPendingRestore(result.document);
            setRestoreConflict(
              !sameSnapshot(result.document.base, initialSnapshot),
            );
          } else {
            setUnreadableDraft(true);
            setDraftReady(false);
            setDraftStorageError("draft_unreadable");
          }
        }
        setRemoteReadyOwner(draftOwner);
      })
      .catch((cause) => {
        if (active) {
          remoteBlocked.current = true;
          setDraftStorageError(cause, "draft_load_failed");
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    authenticated,
    draftOwner,
    draftStorageKey,
    anonymousDraftKey,
    remotePath,
    initialSnapshot,
    setDraftStorageError,
    draftReadVersion,
  ]);
  const persistRemote = useCallback(
    (document: StoredEditorDraft): Promise<void> => {
      if (!authenticated) return Promise.resolve();
      if (!remoteReady)
        return Promise.reject(
          new ApiError(503, "Draft recovery unavailable", "draft_load_failed"),
        );
      const next = remoteWrites.current.then(async () => {
        if (discardInFlight.current) return;
        if (boundAccount.current !== activeAccount.current)
          throw new Error("account_changed");
        const result = await apiFetch<{ version: string }>(remotePath, {
          method: "PUT",
          body: JSON.stringify({ version: remoteVersion.current, document }),
        });
        remoteVersion.current = result.version;
        remoteBlocked.current = false;
      });
      remoteWrites.current = next.catch((cause) => {
        remoteBlocked.current = true;
        setDraftStorageError(cause);
      });
      return next;
    },
    [authenticated, remoteReady, remotePath, setDraftStorageError],
  );

  const interruptGeneration = useCallback(
    (message: string) => {
      generationEpoch.current += 1;
      if (draftStorageKey)
        writeEditorStorage(
          `${draftStorageKey}:interrupted`,
          String(Date.now()),
        );
      setGenerationDeadline(null);
      setProfileGenerating(false);
      setReferenceBusy(false);
      setUnfinishedReplacement(true);
      setGenerationNotice(message);
    },
    [draftStorageKey, setGenerationNotice],
  );
  useEffect(() => {
    if (!generationDeadline) return;
    const timer = window.setTimeout(
      () => interruptGeneration("assistant_timeout"),
      Math.max(0, generationDeadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [generationDeadline, interruptGeneration]);

  useEffect(() => {
    if (!draftStorageKey) return;
    if (preservePendingCreationRef.current) {
      const hasLiveContent =
        !sameSnapshot(latestSnapshotRef.current, initialSnapshot) ||
        Boolean(latestConversationRef.current?.messages.length);
      if (!hasLiveContent && publicPreview) {
        const anonymousRead = readEditorStorage(anonymousDraftKey);
        const storedAnonymous = parseStoredDraft(
          anonymousRead.ok ? anonymousRead.value : null,
        );
        if (storedAnonymous) {
          const { merged } = mergeAgentDraft(
            storedAnonymous.base,
            storedAnonymous.current,
            initialSnapshot,
          );
          setGuided(storedAnonymous.guided ?? latestInitialGuidedRef.current);
          if (storedAnonymous.conversation) {
            setConversation(storedAnonymous.conversation);
            setConversationKey((value) => value + 1);
          }
          setCandidateImage(storedAnonymous.candidateImage ?? null);
          setVoiceId(merged.voiceId ?? null);
          setVisualDesign(merged.visualDesign ?? null);
          setPortraitCrop(merged.portraitCrop ?? null);
          setHeadPosition(merged.headPosition ?? null);
          setHeadSuggestion(merged.headSuggestion ?? null);
          setName(merged.name);
          setBackstory(merged.backstory);
          setPersonality(merged.personality);
          setStrategyStyle(merged.strategyStyle);
          setWerewolfStrategyStyle(merged.werewolfStrategyStyle);
          setModelPreference(merged.modelPreference ?? "default");
          setAcceptedMaxFrontierAnchor(undefined);
          setModelAuthorizationTouched(false);
          setPerformanceInstructions(merged.performanceInstructions);
          setFullBodyReferenceUrl(merged.fullBodyReferenceUrl);
          setPersonaKey(merged.personaKey);
          setGender(merged.gender);
          setExplicitAvatarUrl(merged.explicitAvatarUrl);
          setCreationRequestId(storedAnonymous.creationRequestId);
          latestSnapshotRef.current = merged;
        }
      }
      recoveredAnonymousDraft.current = draftOwner !== "anonymous";
      setPendingRestore(null);
      setRestoreConflict(false);
      setRestoreAlternatives(null);
      setDraftReady(true);
      return;
    }
    const storedRead = readEditorStorage(draftStorageKey);
    if (!storedRead.ok) {
      setDraftStorageError("draft_local_unavailable");
      setDraftReady(true);
      return;
    }
    const anonymousRead =
      publicPreview && draftOwner !== "anonymous" && !storedRead.value
        ? readEditorStorage(anonymousDraftKey)
        : null;
    const stored = parseStoredDraft(
      storedRead.value ?? (anonymousRead?.ok ? anonymousRead.value : null),
    );
    recoveredAnonymousDraft.current = Boolean(
      stored && anonymousRead?.ok && anonymousRead.value,
    );
    if (!stored) {
      if (storedRead.value) {
        setUnreadableDraft(true);
        setDraftStorageError("draft_unreadable");
        return;
      }
      setDraftReady(true);
      return;
    }
    setPendingRestore(stored);
    setRestoreConflict(!sameSnapshot(stored.base, initialSnapshot));
  }, [
    draftStorageKey,
    initialSnapshot,
    anonymousDraftKey,
    draftOwner,
    publicPreview,
    setDraftStorageError,
  ]);

  useEffect(() => {
    if (
      !draftStorageKey ||
      discarding ||
      submitting ||
      unreadableDraft ||
      !draftReady ||
      pendingRestore ||
      (authenticated && !remoteReady)
    )
      return;
    setDraftPersisted(false);
    if (
      !dirty &&
      !generationDeadline &&
      !unfinishedReplacement &&
      !uploading &&
      !referenceBusy &&
      !referenceRequest.current &&
      !candidateImage &&
      !conversation?.messages.length &&
      guided === initialGuided
    ) {
      if (!removeEditorStorage(draftStorageKey)) {
        setDraftStorageError("draft_local_unavailable");
      }
      return;
    }
    const timeout = window.setTimeout(() => {
      if (discardInFlight.current) return;
      const stored: StoredEditorDraft = {
        version: DRAFT_VERSION,
        savedAt: new Date().toISOString(),
        base: initialSnapshot,
        current: currentSnapshot,
        creationRequestId,
        baseContentRevisionId,
        generationDeadline,
        uploadPending: uploading,
        unfinishedReplacement,
        submission: submission.current,
        referenceRequest: referenceRequest.current,
        candidateImage,
        guided,
        conversation,
      };
      if (writeEditorStorage(draftStorageKey, JSON.stringify(stored))) {
        void persistRemote(stored)
          .then(() => {
            setDraftPersisted(true);
            setDraftStorageError(null);
          })
          .catch(() => setDraftPersisted(false));
      } else {
        setDraftStorageError("draft_failed");
      }
    }, 500);
    return () => window.clearTimeout(timeout);
  }, [
    setDraftStorageError,
    discarding,
    submitting,
    unreadableDraft,
    initialGuided,
    referenceBusy,
    guided,
    conversation,
    candidateImage,
    persistRemote,
    authenticated,
    remoteReady,
    baseContentRevisionId,
    generationDeadline,
    unfinishedReplacement,
    uploading,
    creationRequestId,
    currentSnapshot,
    dirty,
    draftReady,
    draftStorageKey,
    initialSnapshot,
    pendingRestore,
  ]);

  function applyDraft() {
    if (!pendingRestore || !remoteReady || restoreAlternatives) return;
    setGuided(pendingRestore.guided ?? initialGuided);
    const restoredConversation = pendingRestore.conversation;
    setConversation(conversation?.input
      ? { ...(restoredConversation ?? conversation), input: conversation.input }
      : restoredConversation);
    setConversationKey((value) => value + 1);
    if (pendingRestore.referenceRequest) {
      referenceRequest.current =
        pendingRestore.referenceRequest as typeof referenceRequest.current;
      if (draftStorageKey)
        writeEditorStorage(
          draftStorageKey + ":visual-reference",
          JSON.stringify(pendingRestore.referenceRequest),
        );
      const requestId = referenceRequest.current?.requestId;
      if (requestId) {
        const epoch = ++referenceEpoch.current;
        setReferenceBusy(true);
        void observeReference(requestId, epoch)
          .then((result) => {
            if (result) {
              acceptReferenceResult(result);
            }
          })
          .catch((cause) => setReferenceError(cause))
          .finally(() => {
            if (epoch === referenceEpoch.current) setReferenceBusy(false);
          });
      }
    }
    const { merged, conflicts } = mergeAgentDraft(
      pendingRestore.base,
      pendingRestore.current,
      initialSnapshot,
    );
    captureProductEvent("agent_editor_draft_restored", {
      conflicts: conflicts.length,
    });
    setDraftConflicts(conflicts);
    setCandidateImage(pendingRestore.candidateImage ?? null);
    setVoiceId(merged.voiceId ?? null);
    setVisualDesign(merged.visualDesign ?? null);
    setPortraitCrop(merged.portraitCrop ?? null);
    setHeadPosition(merged.headPosition ?? null);
    setHeadSuggestion(merged.headSuggestion ?? null);
    setName(merged.name);
    setBackstory(merged.backstory);
    setPersonality(merged.personality);
    setStrategyStyle(merged.strategyStyle);
    setWerewolfStrategyStyle(merged.werewolfStrategyStyle);
    setModelPreference(merged.modelPreference ?? "default");
    setAcceptedMaxFrontierAnchor(undefined);
    setModelAuthorizationTouched(false);
    setPerformanceInstructions(merged.performanceInstructions);
    setFullBodyReferenceUrl(merged.fullBodyReferenceUrl);
    setPersonaKey(merged.personaKey);
    setGender(merged.gender);
    setExplicitAvatarUrl(merged.explicitAvatarUrl);
    setCreationRequestId(pendingRestore.creationRequestId);
    setBaseContentRevisionId(
      initial?.latestContentRevisionId ?? initial?.contentRevisionId ?? null,
    );
    setGenerationDeadline(null);
    setUnfinishedReplacement(
      Boolean(
        pendingRestore.unfinishedReplacement || pendingRestore.uploadPending,
      ),
    );
    if (
      pendingRestore.generationDeadline &&
      !pendingRestore.referenceRequest &&
      !pendingRestore.candidateImage
    )
      setGenerationNotice("assistant_timeout");
    submission.current = pendingRestore.submission;
    setPendingRestore(null);
    setDraftReady(true);
  }

  useEffect(() => {
    if (
      pendingRestore && remoteReady && !restoreAlternatives && !restoreConflict &&
      !dirty && !conversation?.input && !conversation?.messages.length
    ) applyDraft();
    // Applying a draft is one-shot. An edited editor stays available for comparison.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRestore, remoteReady, restoreAlternatives, restoreConflict, dirty, conversation]);

  // Retire only this tab's active draft pointers. Server receipts remain durable,
  // and the epoch prevents any outstanding request from applying a late result.
  function retireDraft() {
    if (draftStorageKey) {
      // Keep the interruption fence if removing either recoverable pointer fails.
      for (const suffix of ["", ":visual-reference", ":interrupted"]) {
        if (!removeEditorStorage(`${draftStorageKey}${suffix}`)) return false;
      }
    }
    if (recoveredAnonymousDraft.current) {
      if (!removeEditorStorage(anonymousDraftKey)) return false;
      recoveredAnonymousDraft.current = false;
    }
    clearPendingPostAuthAction(draftScope);
    pendingRevealAfterAuthRef.current = false;
    pendingChatSendAfterAuthRef.current = null;
    preservePendingCreationRef.current = false;
    generationEpoch.current += 1;
    referenceEpoch.current += 1;
    referenceRequest.current = null;
    setDraftReady(false);
    setGenerationDeadline(null);
    setProfileGenerating(false);
    setReferenceBusy(false);
    setUnfinishedReplacement(false);
    setAiError(null);
    setReferenceError(null);
    setSaveError(null);
    setDraftStorageError(null);
    setGenerationNotice(null);
    setReviewOpen(false);
    return true;
  }

  async function deleteRemoteDraft() {
    await remoteWrites.current;
    if (authenticated)
      await apiFetch(remotePath, {
        method: "DELETE",
        body: JSON.stringify({ version: remoteVersion.current }),
      });
    remoteVersion.current = null;
  }

  async function discardArtwork() {
    const ids = new Set([
      imageRequest,
      referenceRequest.current?.requestId,
      candidateImage?.requestId,
      pendingRestore?.referenceRequest?.requestId,
      pendingRestore?.candidateImage?.requestId,
    ]);
    for (const id of ids)
      if (typeof id === "string") {
        try {
          await apiFetch(
            "/api/agent-profiles/visual-references/" + id + "/decision",
            { method: "POST", body: JSON.stringify({ decision: "discarded" }) },
          );
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
        }
      }
  }

  async function clearStoredDraft(): Promise<boolean> {
    if (discardInFlight.current) return false;
    discardInFlight.current = true;
    setDiscarding(true);
    generationEpoch.current++;
    referenceEpoch.current++;
    setProfileGenerating(false);
    setVisualPrepassStatus((status) => (status === "running" ? "idle" : status));
    try {
      await deleteRemoteDraft();
      await discardArtwork();
    } catch (cause) {
      setDraftStorageError(cause, "discard_failed");
      setConfirmDiscard(false);
      setChatCancelNonce((n) => n + 1);
      discardInFlight.current = false;
      setDiscarding(false);
      return false;
    }
    if (!retireDraft()) {
      setDraftStorageError("discard_failed");
      setConfirmDiscard(false);
      setChatCancelNonce((n) => n + 1);
      discardInFlight.current = false;
      setDiscarding(false);
      return false;
    }
    discardInFlight.current = false;
    setDiscarding(false);
    setPendingRestore(null);
    setRestoreAlternatives(null);
    setUnreadableDraft(false);
    setDraftStorageError(null);
    setDraftReady(true);
    if (profileRequestBlocked) {
      profileRequestChecked.current = false;
      setProfileRequestBlocked(false);
    }
    return true;
  }

  const handleAutoSendConsumed = useCallback((id: string) => {
    try {
      clearCampaignIdea(id);
    } catch {
      // Ignore storage cleanup errors once dispatch has started.
    }
    setPendingAutoSend((current) => (current?.id === id ? null : current));
    if (typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("idea")) {
          url.searchParams.delete("idea");
          window.history.replaceState(
            window.history.state,
            "",
            `${url.pathname}${url.search}${url.hash}`,
          );
        }
      } catch {
        // Ignore history restrictions in non-standard browser contexts.
      }
    }
  }, []);

  async function handleStartFreshWithIdea(idea: ResolvedCampaignIdea) {
    const cleared = await clearStoredDraft();
    if (!cleared) return false;
    setVoiceId(initialSnapshot.voiceId ?? null);
    setVisualDesign(initialSnapshot.visualDesign);
    setHeadPosition(initialSnapshot.headPosition);
    setHeadSuggestion(initialSnapshot.headSuggestion);
    setPortraitCrop(initialSnapshot.portraitCrop);
    setName(initialSnapshot.name);
    setBackstory(initialSnapshot.backstory);
    setPersonality(initialSnapshot.personality);
    setModelPreference(initialSnapshot.modelPreference ?? "default");
    setAcceptedMaxFrontierAnchor(undefined);
    setModelAuthorizationTouched(false);
    setStrategyStyle(initialSnapshot.strategyStyle);
    setWerewolfStrategyStyle(initialSnapshot.werewolfStrategyStyle);
    setPerformanceInstructions(initialSnapshot.performanceInstructions);
    setFullBodyReferenceUrl(initialSnapshot.fullBodyReferenceUrl);
    setPersonaKey(initialSnapshot.personaKey);
    setGender(initialSnapshot.gender);
    setExplicitAvatarUrl(initialSnapshot.explicitAvatarUrl);
    setCandidateImage(null);
    setCreationTraitIds([]);
    setEditHistory([]);
    setAllowAIChoose(!initial?.personaKey);
    setCreationRequestId(createRequestId());
    setConversation(undefined);
    setConversationKey((value) => value + 1);
    setPendingAutoSend({
      id: idea.id,
      text: idea.text,
      turnstileToken: idea.turnstileToken,
    });
    return true;
  }

  const visualOffer =
    !visualDesign?.trim() ||
    !performanceInstructions.trim() ||
    !fullBodyReferenceUrl
      ? "This character is missing visual presentation details or a full-body reference. Would you like me to update their visuals?"
      : null;
  const missingDetails = [
    !name.trim() && "name",
    !personality.trim() && "personality",
    !gender && "gender",
    !personaKey && "archetype",
  ]
    .filter(Boolean)
    .join(", ");

  async function completeMissingDetails() {
    if (draftRecovering || generationBusy || uploading || submitting) return;
    const fields = characterEditFields(
      {
        name,
        personaKey,
        gender,
        personality,
        backstory,
        strategyStyle,
        werewolfStrategyStyle,
        performanceInstructions,
        visualDesign,
      },
      [],
    );
    await handleGenerate({
      message:
        "Complete the missing details from this existing character. Infer missing gender and archetype from the character. Preserve all populated fields and existing images.",
      sections: fields,
    });
  }

  async function handleAdvancedSend(incomingMessage?: string) {
    if (
      draftRecovering ||
      generationBusy ||
      uploading ||
      submitting ||
      profileRequestBlocked
    )
      return;
    const message =
      incomingMessage?.trim() ||
      changeRequest.trim() ||
      "Create a character using the selected ingredients.";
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
    const prompt = assistantNote ?? visualOffer;
    const history = [
      ...editHistory,
      ...(prompt ? [`assistant: ${prompt}`] : []),
    ]
      .slice(-24)
      .map((line) => line.slice(0, 2000));
    const epoch = beginGeneration();
    setGeneratingFields([]);
    setProfileGenerating(true);
    setAiError(null);
    try {
      const command = await apiFetch<CharacterEditCommand>(
        "/api/agent-profiles/edit-assistant",
        {
          method: "POST",
          body: JSON.stringify({ context, message, history }),
          signal: AbortSignal.timeout(60_000),
        },
      );
      if (epoch !== generationEpoch.current) return;
      if (command.tool === "clarify") {
        setAssistantNote(command.message);
        setConversation({
          stage: "review",
          messages: [{ role: "user", text: message }, { role: "assistant", text: command.message }],
          input: "",
          sections: [],
          ended: false,
        });
        setConversationKey(value => value + 1);
        setChangeRequest("");
        setEditHistory([...history, `user: ${message}`].slice(-22));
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
        setEditHistory([...history, `user: ${message}`].slice(-22));
        const reply =
          images
            ? "I updated the visual presentation. Review the character images before saving."
            : !fullBodyReferenceUrl
              ? "I updated the requested fields. This character still needs a full-body reference. Would you like me to update their visuals?"
              : "I updated the requested fields. Your existing visuals are unchanged.";
        setAssistantNote(reply);
        setConversation({
          stage: "review",
          messages: [{ role: "user", text: message }, { role: "assistant", text: reply }],
          input: "",
          sections: [],
          ended: false,
        });
        setConversationKey(value => value + 1);
      }
    } catch (error) {
      if (epoch === generationEpoch.current) setAiError(error);
    } finally {
      if (epoch === generationEpoch.current) {
        setProfileGenerating(false);
        setGenerationDeadline(null);
      }
    }
  }

  // A profile request is a one-shot handoff in this tab, not a URL or account record.
  useEffect(() => {
    if (
      !profileRequest ||
      profileRequestChecked.current ||
      !account?.id ||
      !initial ||
      draftRecovering ||
      draftScope !== `edit:${initial.id}`
    )
      return;
    const key = agentEditRequestKey(account.id, initial.id);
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
    const drafts = findAgentDrafts(account.id, initial.id);
    if (!drafts.ok) {
      profileRequestChecked.current = true;
      setAiError("draft_load_failed");
      return;
    }
    if (!draftReady && !drafts.scopes.length) return;
    profileRequestChecked.current = true;
    setChangeRequest(incoming.value);
    if (drafts.scopes.length || pendingRestore) {
      setProfileRequestBlocked(true);
      setAiError("draft_pending");
      return;
    }
    if (!removeEditorStorage(key)) {
      setProfileRequestBlocked(true);
      setAiError("request_unavailable");
      return;
    }
    void handleAdvancedSend(incoming.value);
    // The ref makes this a one-shot handoff after draft recovery has settled.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    account?.id,
    initial,
    draftRecovering,
    draftScope,
    draftReady,
    pendingRestore,
    profileRequest,
  ]);

  function requestAccount(pendingSend?: {
    text: string;
    creationTraitIds: AgentCreationTraitId[];
    sections: CharacterSection[];
  }) {
    void saveLocalDraft();
    if (pendingSend) {
      const action: Extract<PendingPostAuthAction, { kind: "chat_send" }> = {
        id: createRequestId(),
        kind: "chat_send",
        savedAt: Date.now(),
        text: pendingSend.text,
        creationTraitIds: [...pendingSend.creationTraitIds],
        sections: [...pendingSend.sections],
      };
      pendingChatSendAfterAuthRef.current = action;
      pendingRevealAfterAuthRef.current = false;
      preservePendingCreationRef.current = true;
      writePendingPostAuthAction(draftScope, action);
    } else if (dirty || Boolean(conversation?.messages.length)) {
      preservePendingCreationRef.current = true;
    }
    openCreateAccount();
  }

  function applyGeneratedCharacter(result: GeneratePersonalityResult) {
    latestSnapshotRef.current = {
      ...latestSnapshotRef.current,
      name: result.name,
      backstory: result.backstory ?? "",
      personality: result.personality,
      strategyStyle: result.strategyStyle ?? "",
      werewolfStrategyStyle: result.werewolfStrategyStyle ?? "",
      personaKey: result.personaKey,
      gender: result.gender,
      performanceInstructions: result.performanceInstructions,
      visualDesign: result.visualDesign?.trim()
        ? result.visualDesign
        : (latestSnapshotRef.current.visualDesign ?? ""),
    };
    setName(result.name);
    setBackstory(result.backstory ?? "");
    setPersonality(result.personality);
    setStrategyStyle(result.strategyStyle ?? "");
    setWerewolfStrategyStyle(result.werewolfStrategyStyle ?? "");
    setPersonaKey(result.personaKey);
    setGender(result.gender);
    setPerformanceInstructions(result.performanceInstructions);
    setVisualDesign((current) =>
      result.visualDesign?.trim() ? result.visualDesign : (current ?? ""),
    );
    setAllowAIChoose(false);
  }

  async function handleAnonymousMessage(
    message: string,
    turnstileToken?: string,
    context?: {
      history: string[];
      draft: CharacterChatProfile;
      sections?: CharacterField[];
      continuationToken?: string;
    },
  ) {
    const epoch = ++generationEpoch.current;
    setGeneratingFields(
      context?.sections?.length ? [...context.sections] : [...CHARACTER_FIELDS],
    );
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
        ...(context?.continuationToken
          ? { continuationToken: context.continuationToken }
          : {}),
      });
      if (
        !formMountedRef.current ||
        discardInFlight.current ||
        epoch !== generationEpoch.current
      ) {
        return {
          action: "clarify" as const,
          reply: "",
          hasCharacter: false,
          stale: true,
        };
      }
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
      if (
        !formMountedRef.current ||
        discardInFlight.current ||
        epoch !== generationEpoch.current
      ) {
        return {
          action: "clarify" as const,
          reply: "",
          hasCharacter: false,
          stale: true,
        };
      }
      if (
        error instanceof ApiError &&
        error.code === "anonymous_signup_required"
      ) {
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
  }

  function hasPendingReferenceRequest() {
    const savedReference = draftStorageKey
      ? readEditorStorage(`${draftStorageKey}:visual-reference`)
      : null;
    return Boolean(
      referenceRequest.current ||
        referenceBusy ||
        (savedReference?.ok && savedReference.value),
    );
  }

  async function handleSignedInCreationTurn(input: {
    message: string;
    creationTraitIds: AgentCreationTraitId[];
    history: string[];
    draft: CharacterChatProfile;
    sections: CharacterField[];
    hasImage: boolean;
    editing: boolean;
    continuationToken?: string;
  }) {
    const epoch = ++generationEpoch.current;
    setGeneratingFields(
      input.sections.length ? [...input.sections] : [...CHARACTER_FIELDS],
    );
    setProfileGenerating(true);
    try {
      const hasExistingDraft = Boolean(
        input.draft.personality.trim() ||
          input.draft.backstory.trim() ||
          input.draft.name.trim(),
      );
      const turn = await runAgentCreationTurn({
        message: input.message,
        creationTraitIds: input.creationTraitIds,
        ...(input.history.length ? { history: input.history } : {}),
        ...(hasExistingDraft ? { draft: input.draft } : {}),
        ...(input.sections.length ? { sections: input.sections } : {}),
        hasImage: input.hasImage,
        editing: input.editing,
        ...(input.continuationToken
          ? { continuationToken: input.continuationToken }
          : {}),
      });
      if (
        !formMountedRef.current ||
        discardInFlight.current ||
        epoch !== generationEpoch.current
      ) {
        return {
          action: "clarify" as const,
          reply: "",
          hasCharacter: false,
          stale: true,
        };
      }
      const isVisualAction =
        turn.action === "bring_to_life" || turn.action === "revise_image";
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
      if (
        !formMountedRef.current ||
        discardInFlight.current ||
        epoch !== generationEpoch.current
      ) {
        return {
          action: "clarify" as const,
          reply: "",
          hasCharacter: false,
          stale: true,
        };
      }
      throw error;
    } finally {
      if (formMountedRef.current && epoch === generationEpoch.current) {
        setProfileGenerating(false);
      }
    }
  }

  function runVisualDesignPrepass(
    input: {
      creationTraitIds: AgentCreationTraitId[];
      visualNote: string;
    },
    epoch: number,
  ): Promise<
    | { ok: true; visualDesign: string }
    | { ok: false; cause: unknown; stale?: boolean }
  > {
    setVisualPrepassStatus("running");
    setVisualPrepassError(null);
    return generateAnonymousVisualDesign({
      name: name.trim() || "Contestant",
      gender: gender || "non-binary",
      personaKey: personaKey || "diplomat",
      personality: personality.trim() || backstory.trim() || "A sharp House contestant.",
      backstory: backstory.trim(),
      ...(performanceInstructions.trim()
        ? { performanceInstructions: performanceInstructions.trim() }
        : {}),
      ...(visualDesign?.trim()
        ? { existingVisualDesign: visualDesign.trim() }
        : {}),
      creationTraitIds: input.creationTraitIds,
      ...(input.visualNote.trim() ? { visualNote: input.visualNote.trim() } : {}),
    })
      .then((res) => {
        if (
          !formMountedRef.current ||
          discardInFlight.current ||
          epoch !== generationEpoch.current
        ) {
          return { ok: false as const, cause: null, stale: true };
        }
        setVisualDesign(res.visualDesign);
        setVisualPrepassStatus("ready");
        return { ok: true as const, visualDesign: res.visualDesign };
      })
      .catch((cause: unknown) => {
        if (
          !formMountedRef.current ||
          discardInFlight.current ||
          epoch !== generationEpoch.current
        ) {
          return { ok: false as const, cause: null, stale: true };
        }
        setVisualPrepassStatus("error");
        setVisualPrepassError(
          cause instanceof Error && cause.message
            ? cause.message
            : "Could not prepare visual brief yet.",
        );
        return { ok: false as const, cause };
      });
  }

  async function handlePrepareVisualReveal(input: {
    creationTraitIds: AgentCreationTraitId[];
    visualNote: string;
    precomputedVisualDesign?: string;
  }): Promise<boolean> {
    if (!formMountedRef.current || discardInFlight.current) return false;
    const epoch = ++generationEpoch.current;
    const savedInput = {
      creationTraitIds: [...input.creationTraitIds],
      visualNote: input.visualNote,
    };
    const precomputed = input.precomputedVisualDesign?.trim() ?? "";

    if (precomputed) {
      pendingVisualInputsRef.current = null;
      setVisualDesign(precomputed);
      setVisualPrepassStatus("ready");
      setVisualPrepassError(null);
      pendingVisualPrepassRef.current = Promise.resolve(precomputed);

      if (anonymous) {
        void saveLocalDraft({
          ...latestSnapshotRef.current,
          visualDesign: precomputed,
        });
        pendingChatSendAfterAuthRef.current = null;
        preservePendingCreationRef.current = true;
        pendingRevealAfterAuthRef.current = true;
        writePendingPostAuthAction(draftScope, {
          id: createRequestId(),
          kind: "visual_reveal",
          savedAt: Date.now(),
          visualDesign: precomputed,
          creationTraitIds: [],
          visualNote: input.visualNote,
        });
        setOnboardingSignupOpen(true);
        return true;
      }

      if (imageGenerationBlocked) {
        generations.refresh();
        return false;
      }
      if (hasPendingReferenceRequest()) {
        setAiError("image_pending");
        throw new Error("An image request is already in progress for this draft.");
      }
      const latest = latestSnapshotRef.current;
      latestSnapshotRef.current = {
        ...latest,
        visualDesign: precomputed,
      };
      setCreationTraitIds([]);
      if (!isEditing) {
        setRevealStageOpen(true);
      }
      await generateReference(
        {
          name: latest.name.trim() || "Contestant",
          personaKey: latest.personaKey ?? "",
          performanceInstructions: latest.performanceInstructions,
          visualDesign: precomputed,
        },
        "create",
      );
      return (
        formMountedRef.current &&
        !discardInFlight.current &&
        epoch === generationEpoch.current
      );
    }

    pendingVisualInputsRef.current = savedInput;
    const prepassRun = runVisualDesignPrepass(savedInput, epoch);
    const prepassPromise = prepassRun.then((result) =>
      result.ok ? result.visualDesign : null,
    );
    pendingVisualPrepassRef.current = prepassPromise;

    if (anonymous) {
      void saveLocalDraft();
      pendingChatSendAfterAuthRef.current = null;
      preservePendingCreationRef.current = true;
      pendingRevealAfterAuthRef.current = true;
      const actionId = createRequestId();
      writePendingPostAuthAction(draftScope, {
        id: actionId,
        kind: "visual_reveal",
        savedAt: Date.now(),
        visualDesign: null,
        creationTraitIds: savedInput.creationTraitIds,
        visualNote: savedInput.visualNote,
      });
      void prepassRun.then((result) => {
        if (
          !mountedRef.current ||
          !result.ok ||
          !result.visualDesign.trim() ||
          !pendingRevealAfterAuthRef.current
        ) {
          return;
        }
        const currentStored = readPendingPostAuthAction(draftScope);
        if (
          currentStored?.kind !== "visual_reveal" ||
          currentStored.id !== actionId
        ) {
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
        void saveLocalDraft({
          ...latestSnapshotRef.current,
          visualDesign: trimmed,
        });
      });
      setOnboardingSignupOpen(true);
      return true;
    }

    const outcome = await prepassRun;
    if (
      !formMountedRef.current ||
      discardInFlight.current ||
      epoch !== generationEpoch.current ||
      (!outcome.ok && outcome.stale)
    ) {
      return false;
    }
    if (!outcome.ok || !outcome.visualDesign.trim()) {
      // Keep the user's selected visual ingredients and note intact so they can retry
      // rather than burning an image generation with a stale visual brief.
      throw outcome.ok
        ? new Error("Could not prepare visual brief yet.")
        : outcome.cause;
    }
    const finalDesign = outcome.visualDesign.trim();
    const latest = latestSnapshotRef.current;
    latestSnapshotRef.current = {
      ...latest,
      visualDesign: finalDesign,
    };
    pendingVisualInputsRef.current = null;
    setVisualDesign(finalDesign);
    setCreationTraitIds([]);
    if (imageGenerationBlocked) {
      generations.refresh();
      return false;
    }
    if (!isEditing) {
      setRevealStageOpen(true);
    }
    await generateReference(
      {
        name: latest.name.trim() || "Contestant",
        personaKey: latest.personaKey ?? "",
        performanceInstructions: latest.performanceInstructions,
        visualDesign: finalDesign,
      },
      "create",
    );
    return (
      formMountedRef.current &&
      !discardInFlight.current &&
      epoch === generationEpoch.current
    );
  }

  useEffect(() => {
    if (!authenticated || !remoteReady || !draftReady) {
      return;
    }
    if (pendingRevealAfterAuthRef.current) {
      pendingRevealAfterAuthRef.current = false;
      clearPendingPostAuthAction(draftScope);
      let active = true;
      const runPostAuthArtwork = async () => {
        setOnboardingSignupOpen(false);
        if (!isEditing && !imageGenerationBlocked) {
          setRevealStageOpen(true);
        }
        let resolvedDesign = pendingVisualPrepassRef.current
          ? await pendingVisualPrepassRef.current
          : null;
        if (!active) return;

        const savedInputs = pendingVisualInputsRef.current;
        let retryCause: unknown = null;
        if (!resolvedDesign?.trim() && savedInputs) {
          // Retry once now that the user is authenticated, preserving their Act II tags & note.
          const retryEpoch = ++generationEpoch.current;
          const retryOutcome = await runVisualDesignPrepass(savedInputs, retryEpoch);
          if (
            !active ||
            !formMountedRef.current ||
            discardInFlight.current ||
            retryEpoch !== generationEpoch.current ||
            (!retryOutcome.ok && retryOutcome.stale)
          ) {
            return;
          }
          if (retryOutcome.ok && retryOutcome.visualDesign.trim()) {
            resolvedDesign = retryOutcome.visualDesign.trim();
          } else if (!retryOutcome.ok) {
            retryCause = retryOutcome.cause;
          }
        }

        if (!resolvedDesign?.trim()) {
          // Pre-pass failed even after retry: keep traits & visual note intact and require
          // explicit retry instead of spending an image credit on the wrong brief.
          setRevealStageOpen(false);
          if (savedInputs) {
            setCreationTraitIds(savedInputs.creationTraitIds);
            if (savedInputs.visualNote.trim()) {
              setConversation((current) =>
                current
                  ? { ...current, stage: "appearance", input: savedInputs.visualNote }
                  : {
                      stage: "appearance",
                      messages: [],
                      input: savedInputs.visualNote,
                      sections: [],
                      ended: false,
                    },
              );
              setConversationKey((value) => value + 1);
            }
          }
          setAiError(
            retryCause ?? new Error("Could not prepare your character's visual brief. Try again when ready."),
          );
          preservePendingCreationRef.current = false;
          return;
        }

        const finalDesign = resolvedDesign.trim();
        const latest = latestSnapshotRef.current;
        latestSnapshotRef.current = {
          ...latest,
          visualDesign: finalDesign,
        };
        pendingVisualInputsRef.current = null;
        setCreationTraitIds([]);
        setVisualDesign(finalDesign);
        await generateReference(
          {
            name: latest.name.trim() || "Contestant",
            personaKey: latest.personaKey ?? "",
            performanceInstructions: latest.performanceInstructions,
            visualDesign: finalDesign,
          },
          "create",
        );
        preservePendingCreationRef.current = false;
      };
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
        setCreationTraitIds(
          pendingChat.creationTraitIds as AgentCreationTraitId[],
        );
      }
      if (pendingChat.sections.length > 0) {
        setConversation((current) => ({
          stage: current?.stage ?? "character",
          messages: current?.messages ?? [],
          input: current?.input ?? "",
          ended: current?.ended ?? false,
          sections: pendingChat.sections as CharacterSection[],
        }));
        setConversationKey((value) => value + 1);
      }
      setPendingAutoSend({
        id: createRequestId(),
        text: pendingChat.text,
      });
      preservePendingCreationRef.current = false;
      return;
    }

    preservePendingCreationRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once when post-signup auth + remote draft version + local draft restoration settle
  }, [authenticated, remoteReady, draftReady]);

  async function handleGenerate(options?: {
    message: string;
    sections?: CharacterSection[];
    appearance?: boolean;
    images?: boolean;
    imageOperation?: "create" | "edit";
  }) {
    if (draftRecovering) return false;
    if ((options?.appearance || options?.images) && imageGenerationBlocked) {
      generations.refresh();
      return false;
    }
    if (anonymous) {
      if (options?.appearance || options?.images) {
        const visualNote = options.message?.trim() ?? "";
        const targetVisualDesign = !visualNote
          ? (visualDesign ?? "").trim() || null
          : null;
        pendingVisualPrepassRef.current = targetVisualDesign
          ? Promise.resolve(targetVisualDesign)
          : null;
        pendingVisualInputsRef.current = targetVisualDesign
          ? null
          : {
              creationTraitIds: [...creationTraitIds],
              visualNote,
            };
        pendingChatSendAfterAuthRef.current = null;
        pendingRevealAfterAuthRef.current = true;
        preservePendingCreationRef.current = true;
        writePendingPostAuthAction(draftScope, {
          id: createRequestId(),
          kind: "visual_reveal",
          savedAt: Date.now(),
          visualDesign: targetVisualDesign,
          creationTraitIds: targetVisualDesign ? [] : [...creationTraitIds],
          visualNote,
        });
      }
      requestAccount();
      return false;
    }
    if (boundAccount.current !== activeAccount.current) {
      setAiError("account_changed");
      return false;
    }
    const request = options?.message ?? changeRequest;
    if (!request.trim() && (isEditing || creationTraitIds.length === 0)) {
      setAiError("assistant_input");
      return;
    }
    const savedReference = draftStorageKey
      ? readEditorStorage(`${draftStorageKey}:visual-reference`)
      : null;
    if (
      (options?.appearance || options?.images) &&
      (referenceRequest.current || (savedReference?.ok && savedReference.value))
    ) {
      setAiError("image_pending");
      return;
    }
    const epoch = beginGeneration();
    const selectedFields = options?.appearance ? ["visualDesign" as const] : options?.sections;
    setGeneratingFields(selectedFields?.length
      ? characterEditFields(currentSnapshot, selectedFields)
      : [...CHARACTER_FIELDS]);
    setProfileGenerating(true);
    setAiError(null);
    setSaveError(null);
    setAssistantNote(null);
    try {
      const params: GeneratePersonalityParams = {
        selectedFields: options?.appearance
          ? ["visualDesign"]
          : (options?.sections as CharacterField[] | undefined),
        changeRequest: options
          ? `${options.appearance ? "Update visualDesign using this appearance request. Preserve the character's identity. " : ""}${request}`
          : request.trim() || undefined,
        allowPersonaChange: options
          ? !options.appearance &&
            (!options.sections?.length ||
              options.sections.includes("personaKey"))
          : allowAIChoose,
        ...(isEditing ? {} : { creationTraitIds }),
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
          ...((options?.appearance || options?.images) ? {
            avatarUrl: avatarUrl ?? null,
            fullBodyReferenceUrl,
          } : {}),
        };
      } else {
        if (!allowAIChoose) params.archetype = personaKey ?? "strategic";
        params.gender = gender || undefined;
      }
      const result = await generatePersonality(params);
      if (epoch !== generationEpoch.current) return;
      setGenerationDeadline(null);
      const editedFields = params.selectedFields?.length
        ? characterEditFields(
            params.existingProfile ?? {},
            params.selectedFields,
          )
        : null;
      const change = (section: CharacterSection) =>
        editedFields ? editedFields.includes(section) : !options?.appearance;
      if (change("name")) setName(result.name);
      if (change("backstory")) setBackstory(result.backstory ?? "");
      if (change("personality")) setPersonality(result.personality);
      if (change("strategyStyle")) setStrategyStyle(result.strategyStyle ?? "");
      if (change("werewolfStrategyStyle"))
        setWerewolfStrategyStyle(result.werewolfStrategyStyle ?? "");
      if (change("personaKey")) setPersonaKey(result.personaKey);
      setAllowAIChoose(false);
      if (change("gender")) setGender(result.gender);
      if (change("performanceInstructions"))
        setPerformanceInstructions(result.performanceInstructions);
      if (change("visualDesign")) setVisualDesign(result.visualDesign);
      setValidationErrors((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([field]) => !change(field as CharacterSection),
          ),
        ),
      );
      setProfileGenerating(false);

      if (options?.appearance || options?.images) {
        const success = await generateReference(
          {
            name: change("name") ? result.name : name,
            personaKey: change("personaKey")
              ? result.personaKey
              : (personaKey ?? "strategic"),
            performanceInstructions: change("performanceInstructions")
              ? result.performanceInstructions
              : performanceInstructions,
            visualDesign: result.visualDesign,
          },
          options?.imageOperation,
        );
        if (!success) return false;
      }
      setChangeRequest("");
      setAssistantNote(
        "I applied the requested profile changes to this draft. Review them above before saving.",
      );
      return true;
    } catch (error) {
      if (epoch !== generationEpoch.current) return;
      setGenerationDeadline(null);
      setUnfinishedReplacement(true);
      setAiError(error);
      return false;
    } finally {
      if (epoch === generationEpoch.current) setProfileGenerating(false);
    }
  }

  function focusField(id: string) {
    setRevealStageOpen(false);
    setGuided(false);
    setReviewOpen(false);
    setAdvancedSection(
      id.includes("strategy") || id.includes("Strategy")
        ? "strategy"
        : "character",
    );
    window.requestAnimationFrame(() => {
      const field = document.getElementById(id);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: "center" });
    });
  }

  const missingFullBodyPortraitCrop = Boolean(
    fullBodyReferenceUrl &&
      (!portraitCrop || portraitCrop.sourceUrl !== fullBodyReferenceUrl) &&
      (!explicitAvatarUrl || explicitAvatarUrl === fullBodyReferenceUrl),
  );
  const headConfirmationRequired = Boolean(
    fullBodyReferenceUrl &&
      (!headPosition || headPosition.sourceUrl !== fullBodyReferenceUrl) &&
      (isEditing
        ? fullBodyReferenceUrl !== initialSnapshot.fullBodyReferenceUrl ||
          initialSnapshot.headPosition ||
          headSuggestion ||
          missingFullBodyPortraitCrop
        : true),
  );
  const candidateSuggestedArtwork = hasSuggestedPortrait(candidateImage)
    ? candidateImage
    : null;
  const suggestedArtwork = focusedEntry ? candidateSuggestedArtwork : null;

  function openReview() {
    captureProductEvent("agent_editor_review_opened", { editing: isEditing });
    setReviewOpen(true);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (suggestedArtwork) {
      if (entryCandidateSaveDisabled) return;
      if (!hasProfileChanges) {
        await submitDraft({ suggested: suggestedArtwork });
        return;
      }
      setSubmitting(true);
      try {
        if (await decideCandidate("selected", true)) openReview();
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (reviewDisabled) return;
    if (candidateImage) {
      const useSuggested = Boolean(candidateSuggestedArtwork);
      setSubmitting(true);
      try {
        if (!(await decideCandidate("selected", useSuggested))) return;
      } finally {
        setSubmitting(false);
      }
      if (useSuggested) openReview();
      return;
    }
    if (headConfirmationRequired && fullBodyReferenceUrl) {
      setPortraitEditor({
        sourceUrl: fullBodyReferenceUrl,
        continueToSubmission: !focusedEntry,
      });
      return;
    }
    if (artworkOnly && (!focusedEntry || fullBodyReferenceUrl)) {
      await submitDraft();
      return;
    }
    openReview();
  }

  async function submitDraft(artwork?:
    | { suggested: CharacterImageDraft }
    | { portrait: Pick<EditorSnapshot, "explicitAvatarUrl" | "portraitCrop" | "headPosition" | "headSuggestion"> },
  ) {
    const suggested = artwork && "suggested" in artwork ? artwork.suggested : undefined;
    const confirmedPortrait = artwork && "portrait" in artwork ? artwork.portrait : undefined;
    if (anonymous) {
      requestAccount();
      return;
    }
    if (boundAccount.current !== activeAccount.current) {
      setSaveError("account_changed");
      return;
    }
    if (
      profileGenerating ||
      submitting ||
      (!suggested && (confirmedPortrait
        ? confirmedPortrait.headPosition?.sourceUrl !== fullBodyReferenceUrl
        : uploading || headConfirmationRequired))
    )
      return;
    const errors: Record<string, string> = {};
    if (!name.trim()) errors.name = "Agent name is required.";
    if (!personality.trim()) errors.personality = "Personality is required.";
    if (!gender) errors.gender = "Select a gender for this Agent.";
    if (
      strategyComparison?.requireChange &&
      (normalizedStrategy(
        comparingWerewolf ? werewolfStrategyStyle : strategyStyle,
      ) === normalizedStrategy(strategyComparison.initialWorking) ||
        normalizedStrategy(
          comparingWerewolf ? werewolfStrategyStyle : strategyStyle,
        ) === normalizedStrategy(strategyComparison.baseline))
    ) {
      errors[comparingWerewolf ? "werewolfStrategyStyle" : "strategyStyle"] =
        "Edit the suggested strategy before saving this custom update.";
    }
    setValidationErrors(errors);
    const firstError = [
      "name",
      "gender",
      "strategyStyle",
      "werewolfStrategyStyle",
      "personality",
    ].find((field) => errors[field]);
    if (firstError) {
      focusField(
        firstError === "gender" ? "agent-gender-male" : `agent-${firstError}`,
      );
      return;
    }

    setSubmitting(true);
    setSaveError(null);
    let completed = false;
    try {
      // The candidate decision updates React state. Save the exact selection in this request.
      const snapshot = suggested
        ? selectArtwork(suggested, currentSnapshot, true)
        : { ...currentSnapshot, ...confirmedPortrait };
      if (suggested && !(await decideCandidate("selected", true, suggested))) return;
      const shouldSubmitModelPreference =
        !isEditing ||
        modelAuthorizationTouched ||
        JSON.stringify(modelPreference) !==
          JSON.stringify(initialSnapshot.modelPreference);
      const params: AgentProfileWriteParams = {
        ...(shouldSubmitModelPreference
          ? {
              modelPreference,
              ...(acceptedMaxFrontierAnchor !== undefined
                ? { acceptedMaxFrontierAnchor }
                : {}),
            }
          : {}),
        voiceId,
        name: name.trim(),
        personality: personality.trim(),
        backstory: backstory.trim(),
        strategyStyle: strategyStyle.trim(),
        werewolfStrategyStyle: werewolfStrategyStyle.trim(),
        performanceInstructions: performanceInstructions.trim(),
        fullBodyReferenceUrl: snapshot.fullBodyReferenceUrl,
        personaKey: personaKey ?? undefined,
        gender: gender as AgentGender,
        avatarUrl: snapshot.explicitAvatarUrl,
        visualDesign,
        portraitCrop: snapshot.portraitCrop,
        headPosition: snapshot.headPosition,
        expectedContentRevisionId: baseContentRevisionId,
      };
      const fingerprint = JSON.stringify(params);
      if (!submission.current || submission.current.fingerprint !== fingerprint)
        submission.current = { id: createRequestId(), fingerprint };
      if (!(await saveLocalDraft(snapshot, { uploadPending: false, selectedCandidate: Boolean(suggested) })))
        throw new Error(
          "Save the recovery draft before submitting. Your changes are retained here.",
        );
      const saved = await onSubmit(
        { ...params, submissionId: submission.current.id },
        { creationRequestId },
      );
      if (referenceRequest.current || (candidateImage && !suggested)) {
        const base = { ...snapshot };
        await persistRemote({
          version: DRAFT_VERSION,
          savedAt: new Date().toISOString(),
          base,
          current: base,
          baseContentRevisionId:
            saved?.latestContentRevisionId ?? baseContentRevisionId,
          creationRequestId,
          referenceRequest: referenceRequest.current,
          candidateImage: suggested ? null : candidateImage,
          guided,
          conversation,
        });
      } else await deleteRemoteDraft();
      if (!retireDraft()) {
        setDraftStorageError("discard_failed");
      }
      completed = true;
    } catch (error) {
      console.warn("[agent-editor] Save failed:", error);
      if (error instanceof ApiError && error.code === "agent_name_taken") {
        setSaveError(null);
        setValidationErrors(current => ({
          ...current,
          name: "This name is already in use.",
        }));
        focusField("agent-name");
      } else setSaveError(error);
    } finally {
      if (!completed) setSubmitting(false);
    }
  }

  function requestCancel() {
    if (
      pendingRestore ||
      restoreAlternatives ||
      dirty ||
      Boolean(candidateImage) ||
      Boolean(conversation?.messages.length) ||
      generationBusy ||
      uploading ||
      unfinishedReplacement
    )
      setConfirmDiscard(true);
    else confirmCancel();
  }

  async function confirmCancel() {
    if (discardInFlight.current) return;
    discardInFlight.current = true;
    setDiscarding(true);
    generationEpoch.current++;
    referenceEpoch.current++;
    setProfileGenerating(false);
    setVisualPrepassStatus((status) => (status === "running" ? "idle" : status));
    try {
      await deleteRemoteDraft();
      await discardArtwork();
    } catch (cause) {
      setDraftStorageError(cause, "discard_failed");
      setConfirmDiscard(false);
      setChatCancelNonce((n) => n + 1);
      discardInFlight.current = false;
      setDiscarding(false);
      return;
    }
    if (!retireDraft()) {
      setDraftStorageError("discard_failed");
      setConfirmDiscard(false);
      setChatCancelNonce((n) => n + 1);
      discardInFlight.current = false;
      setDiscarding(false);
      return;
    }
    onCancel();
  }

  const requiredStrategyChangeMissing = Boolean(
    strategyComparison?.requireChange &&
      (normalizedStrategy(
        comparingWerewolf ? werewolfStrategyStyle : strategyStyle,
      ) === normalizedStrategy(strategyComparison.initialWorking) ||
        normalizedStrategy(
          comparingWerewolf ? werewolfStrategyStyle : strategyStyle,
        ) === normalizedStrategy(strategyComparison.baseline)),
  );
  const missingRequired = [
    !name.trim() && "name",
    !personality.trim() && "personality",
    !gender && "gender",
  ].filter((field): field is string => Boolean(field));
  const hasProfileChanges =
    modelAuthorizationTouched ||
    ([
      "name", "gender", "personaKey", "personality", "backstory", "strategyStyle",
      "werewolfStrategyStyle", "performanceInstructions", "visualDesign", "modelPreference", "voiceId",
    ] as const).some((field) => JSON.stringify(currentSnapshot[field]) !== JSON.stringify(initialSnapshot[field]));
  const artworkOnly = isEditing && !hasProfileChanges;
  const artworkBlocked = Boolean(
    referenceError && ["discard", "reload"].includes(referenceError.recovery),
  );
  const entryCandidateBlocked = draftRecovering ||
    unreadableDraft || Boolean(pendingRestore || restoreAlternatives) ||
    draftConflicts.length > 0 || submitting || profileGenerating || referenceBusy || uploading || artworkBlocked;
  const entryCandidateSaveDisabled = entryCandidateBlocked || missingRequired.length > 0;
  const submissionBlockedExceptUpload =
    draftRecovering ||
    missingRequired.length > 0 ||
    unreadableDraft ||
    Boolean(pendingRestore) ||
    draftConflicts.length > 0 ||
    submitting ||
    profileGenerating ||
    requiredStrategyChangeMissing;
  const submissionBlocked = submissionBlockedExceptUpload || uploading;
  const reviewDisabled =
    submissionBlocked ||
    (!dirty && !candidateImage) ||
    (referenceBusy && !fullBodyReferenceUrl);

  async function decideCandidate(
    decision: "selected" | "discarded",
    useSuggested = false,
    candidateOverride: CharacterImageDraft | null = candidateImage,
    options?: { submitDirectlyOnCrop?: boolean },
  ) {
    const result = candidateOverride;
    if (!result) return false;
    try {
      // Persist selection first so another tab cannot silently replace this decision.
      if (pendingRestore || draftConflicts.length)
        throw new Error("Resolve the saved draft before selecting artwork.");
      if (decision === "selected") {
        const current = selectArtwork(result, currentSnapshot, useSuggested);
        await persistRemote({
          version: DRAFT_VERSION,
          savedAt: new Date().toISOString(),
          base: initialSnapshot,
          current,
          baseContentRevisionId,
          creationRequestId,
          guided,
          conversation,
        });
      }
      if (decision === "discarded")
        await persistRemote({
          version: DRAFT_VERSION,
          savedAt: new Date().toISOString(),
          base: initialSnapshot,
          current: currentSnapshot,
          baseContentRevisionId,
          creationRequestId,
          guided,
          conversation,
          referenceRequest: null,
          candidateImage: null,
        });
      await apiFetch(
        "/api/agent-profiles/visual-references/" +
          result.requestId +
          "/decision",
        { method: "POST", body: JSON.stringify({ decision }) },
      );
      generations.retire(result.requestId, "reference");
      if (decision === "selected") {
        setFullBodyReferenceUrl(result.fullBodyReferenceUrl);
        setHeadPosition(useSuggested ? result.headSuggestion ?? null : null);
        setHeadSuggestion(result.headSuggestion ?? null);
        if (result.avatarUrl || useSuggested) setExplicitAvatarUrl(result.avatarUrl ?? result.fullBodyReferenceUrl);
        setPortraitCrop(result.portraitCrop ?? null);
        if (!useSuggested) {
          setPortraitEditor({
            sourceUrl: result.fullBodyReferenceUrl,
            continueToSubmission: options?.submitDirectlyOnCrop
              ? true
              : (isEditing && !focusedEntry) || !isEditing,
            submitDirectlyOnApply: Boolean(options?.submitDirectlyOnCrop),
          });
        }
      }
      setCandidateImage(null);
      return true;
    } catch (cause) {
      setReferenceError(
        cause,
        decision === "selected"
          ? "artwork_select_failed"
          : "artwork_discard_failed",
      );
      return false;
    }
  }
  const initialImageRead = useRef(false);
  useEffect(() => {
    if (
      !imageRequest || initialImageRead.current || !remoteReady ||
      !draftReady || pendingRestore || restoreAlternatives
    ) return;
    initialImageRead.current = true;
    void apiFetch<{
      status: string;
      stage: string;
      result: CharacterImageDraft | null;
      error: string | null;
      errorCode: string | null;
      retryable: boolean;
    }>(
      "/api/agent-profiles/visual-references/" +
        encodeURIComponent(imageRequest),
    )
      .then((job) => {
        if (job.status === "ready") setCandidateImage(job.result);
        else if (job.status === "failed")
          setReferenceError(
            new ApiError(
              409,
              job.error ?? "Image preparation failed",
              job.errorCode ?? undefined,
              job.retryable,
            ),
          );
      })
      .catch((cause) => setReferenceError(cause));
  }, [imageRequest, remoteReady, draftReady, pendingRestore, restoreAlternatives, setReferenceError]);
  async function retrySelectedJob(id = imageRequest) {
    if (!id) return;
    setReferenceBusy(true);
    setReferencePreviewUrl(null);
    setReferenceStage("starting");
    setReferenceStartedAt(null);
    setReferenceError(null);
    const epoch = ++referenceEpoch.current;
    try {
      await apiFetch(
        "/api/agent-profiles/visual-references/" + id + "/retry",
        { method: "POST", signal: AbortSignal.timeout(10_000) },
      ).catch((error: unknown) => {
        if (epoch !== referenceEpoch.current || !referenceConnectionLost(error)) throw error;
        setReferenceChecking(true);
      });
      const result = await observeReference(id, epoch);
      if (result) acceptReferenceResult(result);
    } catch (cause) {
      if (epoch === referenceEpoch.current) setReferenceError(cause);
    } finally {
      if (epoch === referenceEpoch.current) setReferenceBusy(false);
    }
  }

  async function observeReference(
    requestId: string,
    epoch: number,
  ): Promise<CharacterImageDraft | null> {
    referenceStreamAbortRef.current?.abort();
    const controller = new AbortController();
    referenceStreamAbortRef.current = controller;
    const deadlineMs = Date.now() + GENERATION_TIMEOUT_MS;
    const observation = (async (): Promise<CharacterImageDraft | null> => {
      try {
        const terminal = await observeCharacterReferenceJob<CharacterImageDraft>({
          requestId,
          deadlineMs,
          signal: controller.signal,
          isCurrent: () => epoch === referenceEpoch.current,
          onConnectionChecking: (checking) => {
            if (epoch === referenceEpoch.current) setReferenceChecking(checking);
          },
          onSnapshot: (job) => {
            if (epoch !== referenceEpoch.current) return;
            setReferenceChecking(false);
            setReferenceStage(job.stage);
            setReferenceStartedAt(job.createdAt);
            if (job.result?.fullBodyReferenceUrl) {
              setReferencePreviewUrl(job.result.fullBodyReferenceUrl);
            }
          },
        });
        if (!terminal || epoch !== referenceEpoch.current) return null;
        if (terminal.status === "ready" && terminal.result) return terminal.result;
        if (terminal.status === "selected" || terminal.status === "discarded") {
          if (referenceRequest.current?.requestId === requestId) {
            clearReferencePointer();
            setUnfinishedReplacement(false);
          }
          generations.refresh();
          return null;
        }
        if (terminal.status === "ready")
          throw new ApiError(409, "Artwork changed", "artwork_changed");
        if (terminal.status === "failed")
          throw new ApiError(
            409,
            terminal.error ?? "Image preparation failed",
            terminal.errorCode ?? undefined,
            terminal.retryable,
          );
        return null;
      } finally {
        if (referenceStreamAbortRef.current === controller) {
          referenceStreamAbortRef.current = null;
        }
        if (epoch === referenceEpoch.current) setReferenceChecking(false);
      }
    })();
    pendingReferencePromiseRef.current = observation;
    try {
      return await observation;
    } finally {
      if (pendingReferencePromiseRef.current === observation) {
        pendingReferencePromiseRef.current = null;
      }
    }
  }

  function clearReferencePointer() {
    if (draftStorageKey) removeEditorStorage(draftStorageKey + ":visual-reference");
    referenceRequest.current = null;
  }

  function acceptReferenceResult(result: CharacterImageDraft) {
    setGenerationDeadline(null);
    setReferencePreviewUrl(null);
    setCandidateImage(result);
    setUnfinishedReplacement(false);
    clearReferencePointer();
    generations.refresh();
  }

  async function checkImageStatus(id: string) {
    const epoch = ++referenceEpoch.current;
    setReferenceBusy(true);
    setReferenceChecking(true);
    setReferenceError(null);
    try {
      const result = await observeReference(id, epoch);
      if (result) acceptReferenceResult(result);
    } catch (error) {
      if (epoch === referenceEpoch.current) setReferenceError(error);
    } finally {
      if (epoch === referenceEpoch.current) setReferenceBusy(false);
    }
  }

  async function cancelImageInline(row: AgentGeneration) {
    if (cancellingImage) return;
    setCancellingImage(true);
    try {
      await apiFetch("/api/agent-profiles/generations/" + encodeURIComponent(row.id) + "/cancel", {
        method: "POST",
        body: JSON.stringify({ source: row.source }),
        signal: AbortSignal.timeout(10_000),
      });
      await cancelGeneration(row);
    } catch (error) {
      setReferenceError(error, "generation_cancel_failed");
      generations.refresh();
    } finally {
      setCancellingImage(false);
    }
  }

  async function cancelGeneration(row: AgentGeneration) {
    generations.retire(row.id, row.source);
    if (
      row.id !== referenceRequest.current?.requestId &&
      row.id !== candidateImage?.requestId &&
      row.id !== imageRequest
    )
      return;
    ++referenceEpoch.current;
    clearReferencePointer();
    setReferenceBusy(false);
    setReferenceChecking(false);
    setCandidateImage(null);
    setUnfinishedReplacement(false);
    setGenerationDeadline(null);
    setReferenceError(null);
  }
  async function reviewGeneration(row: AgentGeneration) {
    try {
      const job = await apiFetch<{
        status: string;
        result: CharacterImageDraft | null;
      }>("/api/agent-profiles/visual-references/" + row.id);
      if (job.status !== "ready" || !job.result)
        throw new ApiError(409, "Artwork changed", "artwork_changed");
      setCandidateImage(job.result);
    } catch (cause) {
      setReferenceError(cause);
    }
  }
  async function generateReference(
    refined?: {
      name: string;
      personaKey: string;
      performanceInstructions: string;
      visualDesign: string;
    },
    operation: "create" | "edit" = fullBodyReferenceUrl || avatarUrl
      ? "edit"
      : "create",
  ) {
    if (anonymous) {
      const targetVisualDesign = (refined?.visualDesign ?? visualDesign ?? "").trim() || null;
      pendingVisualPrepassRef.current = targetVisualDesign
        ? Promise.resolve(targetVisualDesign)
        : null;
      pendingVisualInputsRef.current = targetVisualDesign
        ? null
        : {
            creationTraitIds: [...creationTraitIds],
            visualNote: "",
          };
      pendingChatSendAfterAuthRef.current = null;
      pendingRevealAfterAuthRef.current = true;
      preservePendingCreationRef.current = true;
      writePendingPostAuthAction(draftScope, {
        id: createRequestId(),
        kind: "visual_reveal",
        savedAt: Date.now(),
        visualDesign: targetVisualDesign,
        creationTraitIds: targetVisualDesign ? [] : [...creationTraitIds],
        visualNote: "",
      });
      requestAccount();
      return false;
    }
    if (
      unreadableDraft ||
      pendingRestore ||
      draftConflicts.length ||
      boundAccount.current !== activeAccount.current
    ) {
      setReferenceError("draft_conflict");
      return false;
    }
    if (imageGenerationBlocked) {
      setRevealStageOpen(false);
      generations.refresh();
      return false;
    }
    if (!remoteReady || remoteBlocked.current) {
      setReferenceError("draft_load_failed");
      return false;
    }
    const epoch = ++referenceEpoch.current;
    setReferenceBusy(true);
    setReferenceStage("starting");
    setReferenceStartedAt(null);
    setReferenceError(null);
    const referenceStorageKey = `${draftStorageKey}:visual-reference`;
    const saved = readEditorStorage(referenceStorageKey);
    if (saved.ok && saved.value && !referenceRequest.current) {
      try {
        referenceRequest.current = JSON.parse(saved.value);
      } catch {
        setReferenceError("draft_unreadable");
        setReferenceBusy(false);
        setGenerationDeadline(null);
        setUnfinishedReplacement(true);
        return;
      }
    }
    const hadSavedRequest = Boolean(referenceRequest.current);
    referenceRequest.current ??= {
      agentId: initial?.id,
      draftScope,
      operation,
      requestId: createRequestId(),
      name,
      personaKey: personaKey ?? "",
      avatarUrl: avatarUrl ?? null,
      fullBodyReferenceUrl,
      performanceInstructions,
      visualDesign: visualDesign ?? "",
      ...refined,
    };
    setReferencePreviewUrl(null);
    if (
      !writeEditorStorage(
        referenceStorageKey,
        JSON.stringify(referenceRequest.current),
      )
    )
      setDraftStorageError("draft_local_unavailable");
    try {
      await persistRemote({
        version: DRAFT_VERSION,
        savedAt: new Date().toISOString(),
        base: initialSnapshot,
        current: latestSnapshotRef.current,
        creationRequestId,
        baseContentRevisionId,
        referenceRequest: referenceRequest.current,
        generationDeadline,
      });
      if (epoch !== referenceEpoch.current) return false;
      const existing = hadSavedRequest
        ? await apiFetch<{ status: string }>(
            "/api/agent-profiles/visual-references/" +
              referenceRequest.current!.requestId,
            { signal: AbortSignal.timeout(5_000) },
          ).catch((cause) => {
            if (cause instanceof ApiError && cause.status === 404) return null;
            throw cause;
          })
        : null;
      if (epoch !== referenceEpoch.current) return false;
      if (!existing || existing.status === "failed") {
        await apiFetch(
          existing?.status === "failed"
            ? "/api/agent-profiles/visual-references/" + referenceRequest.current!.requestId + "/retry"
            : "/api/agent-profiles/visual-reference",
          { method: "POST", body: JSON.stringify(referenceRequest.current), signal: AbortSignal.timeout(10_000) },
        ).catch((error: unknown) => {
          if (epoch !== referenceEpoch.current || !referenceConnectionLost(error)) throw error;
          setReferenceChecking(true);
        });
      }
      if (epoch !== referenceEpoch.current) return false;
      generations.refresh();
      const result = await observeReference(
        referenceRequest.current!.requestId,
        epoch,
      );
      if (!result) return false;
      if (epoch !== referenceEpoch.current) return;
      acceptReferenceResult(result);
      return true;
    } catch (error) {
      if (epoch !== referenceEpoch.current) return;
      setGenerationDeadline(null);
      setReferencePreviewUrl(null);
      setUnfinishedReplacement(true);
      if (error instanceof ApiError && error.code === "generation_exhausted") {
        removeEditorStorage(referenceStorageKey);
        referenceRequest.current = null;
      }
      if (error instanceof ApiError && error.code === "generation_pending")
        generations.refresh();
      setReferenceError(error);
      return false;
    } finally {
      if (epoch === referenceEpoch.current) setReferenceBusy(false);
    }
  }

  async function saveLocalDraft(
    current = latestSnapshotRef.current,
    { uploadPending = uploading, selectedCandidate = false } = {},
  ) {
    if (unreadableDraft) {
      setDraftStorageError("draft_unreadable");
      return false;
    }
    const hasSnapshotChanges = !sameSnapshot(current, initialSnapshot);
    if (
      !hasSnapshotChanges &&
      !generationDeadline &&
      !unfinishedReplacement &&
      !uploadPending &&
      !referenceBusy &&
      !referenceRequest.current &&
      !candidateImage &&
      !conversation?.messages.length &&
      guided === initialGuided
    )
      return true;
    if (!draftStorageKey) {
      setDraftStorageError("sign_in");
      return false;
    }
    const stored: StoredEditorDraft = {
      version: DRAFT_VERSION,
      savedAt: new Date().toISOString(),
      base: initialSnapshot,
      current,
      creationRequestId,
      baseContentRevisionId,
      generationDeadline,
      uploadPending,
      unfinishedReplacement,
      submission: submission.current,
      referenceRequest: referenceRequest.current,
      candidateImage: selectedCandidate ? null : candidateImage,
      guided,
      conversation,
    };
    const localSaved = writeEditorStorage(
      draftStorageKey,
      JSON.stringify(stored),
    );
    setDraftPersisted(false);
    try {
      await persistRemote(stored);
      setDraftPersisted(true);
      setDraftStorageError(localSaved ? null : "draft_local_unavailable");
      return true;
    } catch (cause) {
      setDraftStorageError(cause);
      return false;
    }
  }

  const draftSyncIssue = draftStorageError &&
    ["draft_load_failed", "draft_failed"].includes(draftStorageError.code) ? draftStorageError : null;
  const draftSyncNotice = draftSyncIssue && (
    <section className={styles.inlineRecovery} aria-label="Draft sync">
      <p role="status">Draft sync is unavailable. Your edits are still in this tab.</p>
      <button type="button" onClick={() => recoverIssue(draftSyncIssue)}>Retry sync</button>
    </section>
  );
  const activeIssue =
    (draftStorageError?.code !== "draft_local_unavailable" && !draftSyncIssue
      ? draftStorageError
      : null) ??
    saveError ??
    generations.error ??
    referenceError ??
    aiError ??
    generationNotice ??
    (draftSyncIssue ? null : draftStorageError);
  function recoverIssue(issue: AgentIssue) {
    if (issue.code === "draft_load_failed") {
      setDraftStorageError(null);
      setDraftReadVersion((version) => version + 1);
      return;
    }
    if (issue.code === "generations_load_failed") {
      generations.refresh();
      return;
    }
    if (issue.recovery === "discard") {
      setReviewOpen(false);
      setConfirmDiscard(true);
      return;
    }
    if (issue.recovery === "reload") {
      window.location.reload();
      return;
    }
    if (issue.recovery === "sign_in") {
      requestAccount();
      return;
    }
    if (issue.scope === "draft") {
      void saveLocalDraft();
      return;
    }
    if (issue.scope === "save") {
      void submitDraft();
      return;
    }
    if (issue.scope === "artwork") {
      void (imageRequest ? retrySelectedJob() : generateReference());
    }
  }
  const issueNotice = activeIssue && (
    <AgentIssueNotice
      issue={activeIssue}
      onAction={
        reviewOpen &&
        activeIssue.scope === "save" &&
        activeIssue.recovery === "retry"
          ? undefined
          : () => recoverIssue(activeIssue)
      }
      agentId={initial?.id}
      requestId={referenceRequest.current?.requestId ?? imageRequest}
    />
  );

  const moderationState =
    initial?.ownerContent?.reviewState ?? initial?.reviewState;
  const moderationLabel =
    moderationState === "accepted" || !initial?.ownerContent?.submitted
      ? null
      : initial.ownerContent.submitted.disposition === "rejected"
        ? "Changes need revision"
        : moderationState === "reviewing"
          ? "Reviewing"
          : moderationState === "held"
            ? "Held for moderation"
            : null;
  const currentGeneration = generations.rows.find((row) =>
    initial?.id ? row.agentId === initial.id : row.draftScope === draftScope,
  );
  const activeImageGeneration = generations.rows.find((row) =>
    (row.status === "queued" || row.status === "running") &&
    (initial?.id ? row.agentId === initial.id : row.draftScope === draftScope),
  );
  const blockingImage = !generations.error ? generations.rows.find((row) => row.blocksGeneration) : undefined;
  const referenceStatusId = referenceRequest.current?.requestId ?? imageRequest ??
    (currentGeneration?.source === "reference" ? currentGeneration.id : undefined);
  const canCheckImage = !!referenceStatusId &&
    (referenceError?.code === "artwork_status_unknown" || referenceError?.code === "artwork_recovery_required");
  const stoppedImage = currentGeneration?.source === "reference" && currentGeneration.status === "stopped"
    ? currentGeneration : undefined;
  const canRetryImage = !canCheckImage && !imageGenerationBlocked && !referenceBusy &&
    (!!stoppedImage || (!!referenceRequest.current && !!referenceError));
  const canStartNewImage = referenceError?.code === "artwork_recovery_required" && !imageGenerationBlocked && !referenceBusy;
  useEffect(() => {
    if (!referenceStatusId || referenceError?.code !== "artwork_status_unknown") return;
    const reconnect = () => void checkImageStatus(referenceStatusId);
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
    // The request identity owns recovery after a dropped connection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceStatusId, referenceError?.code]);
  const imageStatus = referenceChecking ? "Checking your image request…"
    : referenceError?.code === "artwork_recovery_required" ? "Image generation stopped. We couldn’t confirm the provider’s result. You can keep editing."
    : canCheckImage ? "We couldn’t confirm whether your image finished. You can keep editing."
    : blockingImage?.status === "running" ? "Your image is still generating. You can keep editing."
    : blockingImage ? "An image request is waiting to start. You can keep editing."
    : canRetryImage ? "Image generation stopped. Your draft is still here. You can keep editing."
    : null;
  const inlineImage = imageStatus && (
    <section className={styles.inlineRecovery} aria-label="Image generation">
      <p role="status">{imageStatus}</p>
      {canCheckImage && (
        <button type="button" disabled={referenceChecking} onClick={() => void checkImageStatus(referenceStatusId!)}>
          Check status
        </button>
      )}
      {canRetryImage && (
        <button type="button" disabled={draftRecovering || !!pendingRestore}
          onClick={() => void (stoppedImage ? retrySelectedJob(stoppedImage.id) : generateReference())}>
          Retry image
        </button>
      )}
      {canStartNewImage && (
        <>
          <span>The earlier request may still count toward your allowance.</span>
          <button type="button" disabled={draftRecovering || !!pendingRestore} onClick={() => {
            if (draftStorageKey && !removeEditorStorage(draftStorageKey + ":visual-reference")) {
              setDraftStorageError("draft_local_unavailable");
              return;
            }
            referenceRequest.current = null;
            void generateReference();
          }}>
            Start new image
          </button>
        </>
      )}
      {blockingImage && (
        <button type="button" disabled={cancellingImage} onClick={() => void cancelImageInline(blockingImage)}>
          {cancellingImage ? "Cancelling image…" : "Cancel image"}
        </button>
      )}
    </section>
  );
  const imageUpdating = referenceBusy || uploading || Boolean(
    activeImageGeneration && !referenceError && (fullBodyReferenceUrl || avatarUrl),
  );
  const imageStage = uploading ? "upload"
    : referenceBusy ? referenceStage : activeImageGeneration?.stage ?? "starting";
  const currentGenerationLabel = currentGeneration
    ? currentGeneration.status === "ready"
      ? "Image ready"
      : currentGeneration.status === "stopped"
        ? "Generation stopped"
        : currentGeneration.status === "queued"
          ? "Queued"
          : "Preparing image"
    : null;
  const activityCount =
    generations.rows.length +
    Number(Boolean(activeIssue)) +
    Number(
      Boolean(pendingRestore || restoreAlternatives || draftConflicts.length),
    ) +
    Number(Boolean(moderationLabel)) +
    Number(headConfirmationRequired);

  const preferences = !anonymous ? (
    <section className={styles.preferences} aria-label="Model and voice">
      <ModelPreferencePicker
        compact
        value={modelPreference}
        onChange={(next, meta) => {
          setModelPreference(next);
          setAcceptedMaxFrontierAnchor(meta?.acceptedMaxFrontierAnchor);
          setModelAuthorizationTouched(true);
        }}
        disabled={submitting || draftRecovering}
      />
      <AgentVoicePicker
        value={voiceId}
        onChange={setVoiceId}
        disabled={submitting || draftRecovering}
        defaultGenderFilter={
          gender === "male" || gender === "female" ? gender : "all"
        }
      />
    </section>
  ) : null;

  const candidateBriefChanged = candidateImage?.basedOn &&
    (candidateImage.basedOn.name !== name ||
      (candidateImage.basedOn.personaKey ?? "") !== (personaKey ?? "") ||
      (candidateImage.basedOn.visualDesign ?? "") !== (visualDesign ?? "") ||
      candidateImage.basedOn.performanceInstructions !== performanceInstructions);
  const entryBody = focusedEntry ? candidateImage?.fullBodyReferenceUrl ?? fullBodyReferenceUrl : null;
  const entryPortrait = candidateImage
    ? suggestedArtwork?.avatarUrl
    : headConfirmationRequired ? null : avatarUrl;
  const candidateActions = (
    <div className={styles.footerActions}>
      <button
        type="button"
        className={styles.primary}
        onClick={() => void decideCandidate("selected")}
      >
        Select
      </button>
      <button type="button" onClick={() => void decideCandidate("discarded")}>
        Discard
      </button>
    </div>
  );

  const awaitingPostAuthReveal =
    authenticated &&
    !isEditing &&
    !imageGenerationBlocked &&
    (pendingRevealAfterAuthRef.current || onboardingSignupOpen);
  const effectiveRevealStageOpen = revealStageOpen || awaitingPostAuthReveal;
  const workspaceHidden =
    (onboardingSignupOpen && anonymous) || effectiveRevealStageOpen;
  const streamlinedGuidedCreate =
    guided &&
    !isEditing &&
    !fullBodyReferenceUrl &&
    !candidateImage &&
    !focusedEntry;
  const hasDiscardableDraft = Boolean(
    pendingRestore ||
      restoreAlternatives ||
      unreadableDraft ||
      dirty ||
      candidateImage ||
      conversation?.messages.length ||
      conversation?.input?.trim() ||
      generationBusy ||
      uploading ||
      unfinishedReplacement,
  );
  const revealAcceptLabel = draftScope.startsWith("create:daily_free:")
    ? "Accept & enter Season 1 →"
    : submitLabel
      ? `${submitLabel} →`
      : "Accept & save agent →";

  return (
    <>
      {onboardingSignupOpen && anonymous && (
        <OnboardingSignupGate
          characterName={name}
          archetypeLabel={personaKey ? getPersonaLabel(personaKey) : undefined}
          visualPrepassStatus={visualPrepassStatus}
          visualPrepassError={visualPrepassError}
          onBackToLook={() => {
            clearPendingPostAuthAction(draftScope);
            pendingRevealAfterAuthRef.current = false;
            pendingChatSendAfterAuthRef.current = null;
            preservePendingCreationRef.current = false;
            const savedInputs = pendingVisualInputsRef.current;
            pendingVisualInputsRef.current = null;
            if (savedInputs) {
              setCreationTraitIds(savedInputs.creationTraitIds);
              if (savedInputs.visualNote.trim()) {
                setConversation((current) =>
                  current
                    ? { ...current, stage: "appearance", input: savedInputs.visualNote }
                    : {
                        stage: "appearance",
                        messages: [],
                        input: savedInputs.visualNote,
                        sections: [],
                        ended: false,
                      },
                );
                setConversationKey((value) => value + 1);
              }
            }
            setOnboardingSignupOpen(false);
          }}
          onComplete={() => {
            // Handled by the post-auth continuation effect once remoteReady settles.
          }}
        />
      )}
      {effectiveRevealStageOpen && !anonymous && (
        <ContestantRevealStage
          characterName={name}
          archetypeLabel={personaKey ? getPersonaLabel(personaKey) : undefined}
          gender={gender}
          candidateImageUrl={
            candidateImage?.fullBodyReferenceUrl ??
            referencePreviewUrl ??
            fullBodyReferenceUrl ??
            null
          }
          referenceStage={referenceStage}
          errorMessage={referenceError?.message ?? null}
          submitErrorMessage={saveError?.message ?? null}
          acceptLabel={revealAcceptLabel}
          acceptBusy={submitting || awaitingPortraitFinalize}
          voiceId={voiceId}
          onVoiceChange={setVoiceId}
          modelPreference={modelPreference}
          onModelPreferenceChange={(next, meta) => {
            setModelPreference(next);
            setAcceptedMaxFrontierAnchor(meta?.acceptedMaxFrontierAnchor);
            setModelAuthorizationTouched(true);
          }}
          paused={revealStagePaused}
          onAccept={async () => {
            const acceptResolved = async (resolved: CharacterImageDraft) => {
              if (hasSuggestedPortrait(resolved)) {
                await submitDraft({ suggested: resolved });
                return;
              }
              // Head detection could not locate a clear head; open the crop dialog
              // pre-populated with a sensible default box before saving.
              setAwaitingPortraitFinalize(true);
              try {
                if (await decideCandidate("selected", false, resolved, { submitDirectlyOnCrop: true })) {
                  setRevealStageOpen(false);
                }
              } finally {
                setAwaitingPortraitFinalize(false);
              }
            };
            if (candidateImage) {
              await acceptResolved(candidateImage);
              return;
            }
            const inFlight = pendingReferencePromiseRef.current;
            if (inFlight) {
              setAwaitingPortraitFinalize(true);
              try {
                const resolved = await inFlight;
                if (resolved) {
                  await acceptResolved(resolved);
                  return;
                }
              } finally {
                setAwaitingPortraitFinalize(false);
              }
            }
            if (headConfirmationRequired && fullBodyReferenceUrl) {
              setPortraitEditor({
                sourceUrl: fullBodyReferenceUrl,
                continueToSubmission: true,
                submitDirectlyOnApply: true,
              });
              setRevealStageOpen(false);
              return;
            }
            await submitDraft();
          }}
          onTryAnotherLook={async () => {
            if (candidateImage) {
              await decideCandidate("discarded");
            } else if (referenceRequest.current) {
              const activeRequestId = referenceRequest.current.requestId;
              referenceEpoch.current += 1;
              referenceStreamAbortRef.current?.abort();
              setReferencePreviewUrl(null);
              setReferenceBusy(false);
              clearReferencePointer();
              await apiFetch(
                "/api/agent-profiles/visual-references/" +
                  encodeURIComponent(activeRequestId) +
                  "/decision",
                { method: "POST", body: JSON.stringify({ decision: "discarded" }) },
              ).catch(() => {});
              generations.refresh();
            }
            setRevealStageOpen(false);
            setConversation((current) =>
              current
                ? { ...current, stage: "appearance" }
                : {
                    stage: "appearance",
                    messages: [],
                    input: "",
                    sections: [],
                    ended: false,
                  },
            );
            setConversationKey((value) => value + 1);
          }}
          onRefineInStudio={() => {
            setRevealStageOpen(false);
          }}
          onRetryArtwork={async () => {
            setReferenceError(null);
            await generateReference(
              {
                name: name.trim() || "Contestant",
                personaKey: personaKey ?? "",
                performanceInstructions,
                visualDesign: visualDesign ?? "",
              },
              "create",
            );
          }}
        />
      )}
      <form
        hidden={workspaceHidden}
        style={workspaceHidden ? { display: "none" } : undefined}
        data-agent-workspace
        onSubmit={handleSubmit}
      className={styles.workspace}
      data-editing={isEditing}
      data-entry-artwork={focusedEntry || undefined}
      data-entry-preview={focusedEntry ? Boolean(fullBodyReferenceUrl || candidateImage || referenceBusy) : undefined}
      data-mode={guided ? "guided" : "advanced"}
      data-streamlined-create={streamlinedGuidedCreate || undefined}
      data-has-art={Boolean(
        fullBodyReferenceUrl || avatarUrl || candidateImage || referenceBusy,
      )}
    >
      <fieldset disabled={submitting || discarding} className="contents">
        <legend className="sr-only">Agent draft</legend>
        {focusedEntry && entryArtwork && (
          <nav className={styles.entryBack} aria-label="Entry navigation">
            <button type="button" onClick={() => {
              if (pendingRestore || restoreAlternatives || unreadableDraft) onCancel();
              else void saveLocalDraft().then((saved) => { if (saved) onCancel(); });
            }}>
              ← Back to {entryArtwork.destination}
            </button>
          </nav>
        )}
        <header className={styles.heading} hidden={focusedEntry}>
          <h1>{name || (isEditing ? "Edit agent" : "Create your agent")}</h1>
          <div className={styles.headerActions}>
            {streamlinedGuidedCreate && activityCount > 0 && (
              <button
                type="button"
                className={styles.activityTrigger}
                aria-label="Activity"
                aria-haspopup="dialog"
                aria-expanded={activityOpen}
                onClick={() => setActivityOpen(true)}
              >
                Activity <span>{activityCount}</span>
              </button>
            )}
            <div className={styles.modes} aria-label="Editing mode">
              <button
                type="button"
                aria-pressed={guided}
                onClick={() => {
                  captureProductEvent("agent_editor_mode_changed", {
                    mode: "guided",
                  });
                  setGuided(true);
                  onAssistant?.();
                }}
              >
                Guided
              </button>
              <button
                type="button"
                aria-pressed={!guided}
                disabled={publicPreview && !authReady}
                onClick={() => {
                  if (anonymous) {
                    requestAccount();
                    return;
                  }
                  captureProductEvent("agent_editor_mode_changed", {
                    mode: "advanced",
                  });
                  setGuided(false);
                  onAdvanced?.();
                }}
              >
                Advanced
              </button>
            </div>
            {streamlinedGuidedCreate && hasDiscardableDraft && (
              <button
                type="button"
                onClick={requestCancel}
              >
                Discard
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (pendingRestore || restoreAlternatives || unreadableDraft) {
                  onCancel();
                  return;
                }
                void saveLocalDraft().then((saved) => {
                  if (saved) onCancel();
                });
              }}
            >
              Close
            </button>
          </div>
        </header>
        {(!guided || focusedEntry) && draftSyncNotice}
          {restoreAlternatives && (
            <section className={styles.review} aria-label="Choose draft">
              <h2>Two drafts differ</h2>
              <p>
                Choose which version to resume. Saving it will replace the other
                account draft.
              </p>
              {(["tab", "account"] as const).map((source) => {
                const draft = restoreAlternatives[source];
                return (
                  <section key={source}>
                    <h3>
                      {source === "tab" ? "This tab" : "Account"}:{" "}
                      {draft.current.name || "Untitled agent"}
                    </h3>
                    <p className={styles.hint}>
                      Saved {new Date(draft.savedAt).toLocaleString()}
                    </p>
                    <details>
                      <summary>Contents</summary>
                      {(
                        [
                          "personality",
                          "backstory",
                          "strategyStyle",
                          "werewolfStrategyStyle",
                          "visualDesign",
                          "performanceInstructions",
                        ] as const
                      ).map(
                        (field) =>
                          draft.current[field] && (
                            <p key={field} className="whitespace-pre-wrap">
                              <strong>
                                {
                                  {
                                    personality: "Personality",
                                    backstory: "Backstory",
                                    strategyStyle: "Influence strategy",
                                    werewolfStrategyStyle: "Werewolf strategy",
                                    visualDesign: "Appearance",
                                    performanceInstructions: "Performance",
                                  }[field]
                                }
                              </strong>{" "}
                              {draft.current[field]}
                            </p>
                          ),
                      )}
                      <p>
                        {agentModelLabel(draft.current.modelPreference) ??
                          "House choice"}{" "}
                        ·{" "}
                        {PLAYER_VOICES.find(
                          (voice) => voice.id === draft.current.voiceId,
                        )?.name ?? "Automatic voice"}
                      </p>
                      {draft.current.fullBodyReferenceUrl && (
                        <OwnedCharacterImage
                          src={draft.current.fullBodyReferenceUrl}
                          alt={draft.current.name || "Draft artwork"}
                          className="max-h-64 w-full object-contain"
                        />
                      )}
                    </details>
                    <button
                      type="button"
                      onClick={() => {
                        setPendingRestore(draft);
                        setRestoreConflict(
                          !sameSnapshot(draft.base, initialSnapshot),
                        );
                        setRestoreAlternatives(null);
                      }}
                    >
                      {source === "tab" ? "Tab" : "Account"}
                    </button>
                  </section>
                );
              })}
            </section>
          )}
          {pendingRestore && !restoreAlternatives && (
            <section
              className="mb-6 rounded-xl border border-phase/30 bg-phase/10 p-4"
              aria-label="Saved local draft"
            >
              <p className="text-sm font-semibold text-text-primary">
                {restoreConflict
                  ? "A local draft was saved from an earlier Agent version."
                  : "A local draft is available."}
              </p>
              <p className="mt-1 text-xs leading-5 text-white/55">
                Saved {new Date(pendingRestore.savedAt).toLocaleString()}. Apply
                it to the editor, or clear it to keep working from this version.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={applyDraft}
                  disabled={!remoteReady}
                  className="influence-button-primary min-h-11 rounded-lg px-4 text-sm font-semibold"
                >
                  Resume
                </button>
                <button
                  type="button"
                  onClick={clearStoredDraft}
                  className="influence-button-secondary min-h-11 rounded-lg px-4 text-sm"
                >
                  Discard
                </button>
              </div>
            </section>
          )}
          {!!draftConflicts.length && (
            <section className={styles.review} aria-label="Draft conflicts">
              <h2>Resolve draft conflicts</h2>
              <p>
                These fields changed both in your draft and in the saved agent.
                Choose which value to keep.
              </p>
              {draftConflicts.map((field) => (
                <div className={styles.change} key={field}>
                  <h3>
                    {
                      {
                        images: "Artwork and portrait",
                        name: "Name",
                        gender: "Gender",
                        personaKey: "Archetype",
                        personality: "Personality",
                        backstory: "Backstory",
                        strategyStyle: "Influence strategy",
                        werewolfStrategyStyle: "Werewolf strategy",
                        performanceInstructions: "Performance",
                        visualDesign: "Appearance",
                        modelPreference: "Preferred model",
                        voiceId: "Voice",
                        fullBodyReferenceUrl: "Artwork",
                        explicitAvatarUrl: "Portrait",
                        portraitCrop: "Portrait crop",
                        headPosition: "Head position",
                        headSuggestion: "Head position",
                      }[field]
                    }
                  </h3>
                  {field === "images" ? (
                    <div className={styles.candidate}>
                      {initialSnapshot.fullBodyReferenceUrl && (
                        <OwnedCharacterImage
                          src={initialSnapshot.fullBodyReferenceUrl}
                          alt="Current saved artwork"
                        />
                      )}
                      {fullBodyReferenceUrl && (
                        <OwnedCharacterImage
                          src={fullBodyReferenceUrl}
                          alt="Restored draft artwork"
                        />
                      )}
                    </div>
                  ) : (
                    <>
                      <del>{JSON.stringify(initialSnapshot[field])}</del>
                      <ins>{JSON.stringify(currentSnapshot[field])}</ins>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setDraftConflicts((fields) =>
                        fields.filter((value) => value !== field),
                      )
                    }
                  >
                    Keep
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const next = { ...currentSnapshot };
                      if (field === "images") {
                        for (const key of imageFields)
                          Object.assign(next, {
                            [key]: initialSnapshot[key],
                          });
                      } else
                        Object.assign(next, {
                          [field]: initialSnapshot[field],
                        });
                      setName(next.name);
                      setPersonality(next.personality);
                      setBackstory(next.backstory);
                      setStrategyStyle(next.strategyStyle);
                      setWerewolfStrategyStyle(next.werewolfStrategyStyle);
                      setVisualDesign(next.visualDesign);
                      setPerformanceInstructions(next.performanceInstructions);
                      setModelPreference(next.modelPreference ?? "default");
                      if (field === "modelPreference") {
                        setAcceptedMaxFrontierAnchor(undefined);
                        setModelAuthorizationTouched(false);
                      }
                      setVoiceId(next.voiceId ?? null);
                      setPersonaKey(next.personaKey);
                      setGender(next.gender);
                      setFullBodyReferenceUrl(next.fullBodyReferenceUrl);
                      setExplicitAvatarUrl(next.explicitAvatarUrl);
                      setHeadPosition(next.headPosition);
                      setHeadSuggestion(next.headSuggestion);
                      setPortraitCrop(next.portraitCrop);
                      setDraftConflicts((fields) =>
                        fields.filter((value) => value !== field),
                      );
                    }}
                  >
                    Current
                  </button>
                </div>
              ))}
            </section>
          )}
        {focusedEntry && inlineImage}
        <div className={styles.layout}>
          {focusedEntry && entryArtwork && (
            <section className={styles.entryCopy}>
              <div className={styles.entryIntro}>
                <p className={styles.entryTarget}>{entryArtwork.target}</p>
                <h1>{candidateImage ? suggestedArtwork ? "Review artwork" : "Set the head and portrait"
                  : fullBodyReferenceUrl ? headConfirmationRequired ? "Confirm the portrait" : "Artwork ready to save"
                    : "Add a full‑body image"}</h1>
                {(candidateImage || !fullBodyReferenceUrl) && <p>{candidateImage
                  ? suggestedArtwork
                    ? "Check the full-body image and headshot before saving."
                    : "Place the head box and crop the portrait."
                  : "Generate a head-to-toe image to use this agent in games."}</p>}
                <div className={styles.entryAgent}>
                  {(initial?.transparentAvatarUrl ?? initial?.avatarUrl) && <OwnedCharacterImage src={(initial?.transparentAvatarUrl ?? initial?.avatarUrl)!} alt="" />}
                  <div><strong>{name}</strong>{(initial?.transparentAvatarUrl ?? initial?.avatarUrl) && <span>Current portrait</span>}</div>
                </div>
              </div>
              {!candidateImage && !fullBodyReferenceUrl && (
                <button type="button" className={styles.primary}
                  disabled={draftRecovering || imageGenerationBlocked || unreadableDraft ||
                    Boolean(pendingRestore) || referenceBusy || artworkBlocked || submitting || !name.trim()}
                  onClick={() => void generateReference()}>
                  {referenceBusy ? "Generating image…" : referenceRequest.current ? "Retry image" : "Generate image"}
                </button>
              )}
              {candidateImage && candidateBriefChanged && (
                <p>The character brief changed during generation. Check that the image still fits before using it.</p>
              )}
              {candidateImage && <div className={styles.footerActions}>
                {suggestedArtwork && (
                  <button type="submit" className={styles.primary} disabled={entryCandidateSaveDisabled}>
                    {hasProfileChanges ? "Review" : submitLabel}
                  </button>
                )}
                <button
                  type="button"
                  className={suggestedArtwork ? undefined : styles.primary}
                  disabled={entryCandidateBlocked}
                  onClick={async () => {
                    const selected = await decideCandidate("selected", Boolean(suggestedArtwork));
                    if (selected && suggestedArtwork)
                      openPortrait(suggestedArtwork.fullBodyReferenceUrl);
                  }}
                >
                  {suggestedArtwork ? "Adjust portrait" : "Set portrait"}
                </button>
                <button type="button" onClick={() => void decideCandidate("discarded")}>Discard</button>
              </div>}
              {fullBodyReferenceUrl && !candidateImage && (headConfirmationRequired ? (
                <button type="button" className={styles.primary}
                  onClick={() => openPortrait(fullBodyReferenceUrl)}>
                  Confirm portrait
                </button>
              ) : (
                <div className={styles.footerActions}>
                  <button type="submit" className={styles.primary} disabled={reviewDisabled || headConfirmationRequired}>
                    {hasProfileChanges ? "Review" : submitLabel}
                  </button>
                  <button type="button" onClick={() => openPortrait(fullBodyReferenceUrl)}>
                    Adjust portrait
                  </button>
                </div>
              ))}
              {entryArtwork.destination !== "agents" && <p className={styles.entryHint}>{entryArtwork.destination === "lobby"
                ? "We’ll try to join this lobby after saving. The lobby can fill or start while you’re getting ready."
                : "We’ll try to join Daily Free after saving."}</p>}
              {missingRequired.length > 0 && !draftRecovering && (
                <button type="button" onClick={() => { setEditProfile(true); setGuided(false); }}>
                  Complete required profile details
                </button>
              )}
            </section>
          )}
          <aside className={styles.art}>
            {" "}
            <div
              className={styles.artStage}
              data-image-updating={imageUpdating || undefined}
              aria-busy={imageUpdating}
            >
              {entryBody ? (
                <div className={styles.entryArtPreview} data-has-portrait={Boolean(entryPortrait)}>
                  <figure>
                    <OwnedCharacterImage src={entryBody} alt={candidateImage ? "New artwork candidate" : `${name} full-body artwork`} />
                    <figcaption>Full-body image</figcaption>
                  </figure>
                  {entryPortrait && <figure>
                    <OwnedCharacterImage src={entryPortrait} alt={`${name} headshot preview`} />
                    <figcaption>Headshot</figcaption>
                  </figure>}
                </div>
              ) : candidateImage ? null : fullBodyReferenceUrl || (avatarUrl && !focusedEntry) ? (
                <OwnedCharacterImage
                  src={
                    fullBodyReferenceUrl
                      ? fullBodyReferenceUrl === initial?.fullBodyReferenceUrl
                        ? (initial?.transparentBodyUrl ?? fullBodyReferenceUrl)
                        : fullBodyReferenceUrl
                      : avatarUrl === initial?.avatarUrl
                        ? (initial?.transparentAvatarUrl ?? avatarUrl!)
                        : avatarUrl!
                  }
                  alt={name || "Character"}
                />
              ) : referenceBusy ? (
                <CharacterFormation name={name} />
              ) : null}
              {candidateImage && !focusedEntry && (
                <div className={styles.candidateReady}>
                  <h2>Artwork ready</h2>
                  <div
                    className={styles.artComparison}
                    data-compare={Boolean(fullBodyReferenceUrl || avatarUrl)}
                  >
                    {(fullBodyReferenceUrl || avatarUrl) && (
                      <figure>
                        <OwnedCharacterImage
                          src={
                            fullBodyReferenceUrl ===
                            initial?.fullBodyReferenceUrl
                              ? (initial?.transparentBodyUrl ??
                                fullBodyReferenceUrl ??
                                (avatarUrl === initial?.avatarUrl ? initial?.transparentAvatarUrl : null) ??
                                avatarUrl!)
                              : (fullBodyReferenceUrl ?? (avatarUrl === initial?.avatarUrl ? initial?.transparentAvatarUrl : null) ?? avatarUrl!)
                          }
                          alt="Current selected artwork"
                        />
                        <figcaption>Current</figcaption>
                      </figure>
                    )}
                    <figure>
                      <OwnedCharacterImage
                        src={candidateImage.fullBodyReferenceUrl}
                        alt="New artwork candidate"
                      />
                      <figcaption>New</figcaption>
                    </figure>
                  </div>
                  {candidateBriefChanged && (
                      <p>
                        The character brief changed during preparation. Compare
                        this image with your current appearance before selecting
                        it.
                      </p>
                    )}
                  {candidateActions}
                </div>
              )}
              {imageUpdating && Boolean(fullBodyReferenceUrl || avatarUrl || candidateImage) && (
                <span className={styles.artActivity} aria-hidden="true">
                  <span className={styles.activityDot} />
                  <AgentOperationActivity
                    stage={imageStage}
                    startedAt={null}
                  />
                </span>
              )}
            </div>
            <div className={styles.artActions} hidden={focusedEntry}>
              <button
                type="button"
                disabled={
                  draftRecovering ||
                  imageGenerationBlocked ||
                  unreadableDraft ||
                  Boolean(pendingRestore) ||
                  referenceBusy ||
                  artworkBlocked ||
                  submitting ||
                  !name.trim()
                }
                onClick={() => void generateReference(undefined, "create")}
              >
                {referenceRequest.current ? "Retry" : "Generate"}
              </button>
              {fullBodyReferenceUrl && (
                <button
                  type="button"
                  disabled={referenceBusy || artworkBlocked || submitting}
                  onClick={() => {
                    setGuidedScope({ section: "visualDesign" });
                    setGuided(true);
                    onAssistant?.();
                  }}
                >
                  Revise
                </button>
              )}
              <button
                type="button"
                disabled={(!fullBodyReferenceUrl && !avatarUrl) || submitting}
                onClick={() =>
                  openPortrait(fullBodyReferenceUrl ?? avatarUrl)
                }
              >
                Portrait
              </button>
            </div>
          </aside>
          <div className={styles.content} hidden={focusedEntry}>
            <div
              hidden={!guided}
              className={guided ? styles.guidedContent : "hidden"}
            >
              <CampaignIdeaHandoff
                requestId={ideaRequest}
                ready={
                  authReady &&
                  anonymousUsageReady &&
                  draftReady &&
                  remoteReady &&
                  !pendingRestore &&
                  !unreadableDraft
                }
                hasConversation={Boolean(
                  conversation?.input ||
                    conversation?.messages.length ||
                    personality.trim() ||
                    fullBodyReferenceUrl,
                )}
                anonymousExhausted={anonymous && anonymousUsed}
                onApply={(resolved) => {
                  if (resolved.autoStart) {
                    setPendingAutoSend({
                      id: resolved.id,
                      text: resolved.text,
                      turnstileToken: resolved.turnstileToken,
                    });
                    return;
                  }
                  setConversation((current) => ({
                    stage: "character",
                    messages: current?.messages ?? [],
                    sections: [],
                    ended: false,
                    input: resolved.text,
                  }));
                  setConversationKey((value) => value + 1);
                }}
                onStartFresh={handleStartFreshWithIdea}
                onRequireAccount={requestAccount}
              />
              <AgentCreationChat
                cancelNonce={chatCancelNonce}
                inlineIssueNotice={
                  streamlinedGuidedCreate &&
                  activeIssue &&
                  !reviewOpen &&
                  !activityOpen
                    ? issueNotice
                    : null
                }
                composerNotice={guided && !focusedEntry ? <>{draftSyncNotice}{inlineImage}</> : null}
                key={conversationKey}
                conversation={conversation}
                onConversationChange={setConversation}
                autoSendRequest={pendingAutoSend}
                onAutoSendConsumed={handleAutoSendConsumed}
                scope={guidedScope}
                onIdentityChange={(section, value) => {
                  if (section === "name") {
                    setName(value);
                    setValidationErrors((current) => ({ ...current, name: "" }));
                  } else {
                    const persona = PERSONAS.find(option => option.key === value);
                    if (persona) setPersonaKey(persona.key);
                  }
                }}
                onGenderChange={(value) => {
                  setGender(value);
                  setValidationErrors((current) => ({
                    ...current,
                    gender: "",
                  }));
                }}
                anonymous={anonymous}
                anonymousUsed={anonymousUsed}
                anonymousRemaining={anonymousRemaining}
                humanSessionValid={humanSessionValid}
                onAnonymousMessage={handleAnonymousMessage}
                onRequireAccount={requestAccount}
                onPrepareVisualReveal={!isEditing ? handlePrepareVisualReveal : undefined}
                visualPrepassBusy={visualPrepassStatus === "running" && !onboardingSignupOpen}
                artworkStarted={
                  referenceBusy ||
                  Boolean(fullBodyReferenceUrl || candidateImage)
                }
                creationTraitIds={creationTraitIds}
                onCreationTraitIdsChange={setCreationTraitIds}
                profile={{
                  name,
                  personality,
                  backstory,
                  strategyStyle,
                  werewolfStrategyStyle,
                  performanceInstructions,
                  visualDesign: visualDesign ?? "",
                  personaKey: personaKey ?? "",
                  gender,
                }}
                onCreationTurn={handleSignedInCreationTurn}
                onAppearance={async (message, operation, precomputedVisualDesign) => {
                  if (!formMountedRef.current || discardInFlight.current) {
                    return false;
                  }
                  const epoch = generationEpoch.current;
                  if (precomputedVisualDesign?.trim()) {
                    if (imageGenerationBlocked) {
                      generations.refresh();
                      return false;
                    }
                    if (hasPendingReferenceRequest()) {
                      setAiError("image_pending");
                      return false;
                    }
                    const finalDesign = precomputedVisualDesign.trim();
                    const latest = latestSnapshotRef.current;
                    latestSnapshotRef.current = {
                      ...latest,
                      visualDesign: finalDesign,
                    };
                    setVisualDesign(finalDesign);
                    await generateReference(
                      {
                        name: latest.name.trim() || "Contestant",
                        personaKey: latest.personaKey ?? "",
                        performanceInstructions: latest.performanceInstructions,
                        visualDesign: finalDesign,
                      },
                      operation,
                    );
                    return (
                      formMountedRef.current &&
                      !discardInFlight.current &&
                      epoch === generationEpoch.current
                    );
                  }
                  const ok = Boolean(
                    await handleGenerate({
                      message,
                      appearance: true,
                      imageOperation: operation,
                    }),
                  );
                  return (
                    ok &&
                    formMountedRef.current &&
                    !discardInFlight.current &&
                    epoch === generationEpoch.current
                  );
                }}
                busy={profileGenerating || uploading}
                updatingFields={updatingFields}
                blocked={
                  draftRecovering ||
                  unreadableDraft ||
                  Boolean(pendingRestore) ||
                  submitting ||
                  (publicPreview && !authReady)
                }
                headRequired={headConfirmationRequired}
                hasImage={Boolean(fullBodyReferenceUrl)}
                onHeadshot={() =>
                  openPortrait(
                    fullBodyReferenceUrl ??
                      portraitCrop?.sourceUrl ??
                      avatarUrl,
                  )
                }
                onIssue={setAiError}
                editing={isEditing}
                preferences={guided && !streamlinedGuidedCreate ? preferences : null}
              />
            </div>
            <div
              hidden={guided}
              className={guided ? "hidden" : styles.advancedContent}
            >
              <div className={styles.tabHeader}>
                <div
                  className={styles.sectionNav}
                  role="tablist"
                  aria-label="Agent sections"
                  onKeyDown={(event) => {
                    const sections = [
                      "character",
                      "strategy",
                      "appearance",
                    ] as const;
                    const index = sections.indexOf(advancedSection);
                    const next =
                      event.key === "ArrowRight"
                        ? (index + 1) % 3
                        : event.key === "ArrowLeft"
                          ? (index + 2) % 3
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? 2
                              : null;
                    if (next === null) return;
                    event.preventDefault();
                    setAdvancedSection(sections[next]!);
                    document
                      .getElementById(`agent-tab-${sections[next]}`)
                      ?.focus();
                  }}
                >
                  {(["character", "strategy", "appearance"] as const).map(
                    (section) => (
                      <button
                        type="button"
                        key={section}
                        role="tab"
                        id={`agent-tab-${section}`}
                        aria-controls="agent-editor-panel"
                        aria-selected={advancedSection === section}
                        tabIndex={advancedSection === section ? 0 : -1}
                        onClick={() => setAdvancedSection(section)}
                      >
                        {section[0].toUpperCase() + section.slice(1)}
                      </button>
                    ),
                  )}
                </div>
                {missingDetails &&
                  (!name.trim() || !personality.trim() || !gender) && (
                    <button
                      type="button"
                      className={styles.complete}
                      disabled={generationBusy}
                      onClick={() => void completeMissingDetails()}
                    >
                      Complete
                    </button>
                  )}
              </div>
              <div
                id="agent-editor-panel"
                role="tabpanel"
                aria-labelledby={`agent-tab-${advancedSection}`}
                tabIndex={0}
                className={styles.tabPanel}
              >
                <aside
                  hidden={advancedSection !== "character"}
                  className={styles.identity}
                >
                  <div className="grid gap-5 lg:grid-cols-2">
                    <div>
                      <label
                        htmlFor="agent-name"
                        className="influence-section-title block mb-2"
                      >
                        Agent name
                      </label>
                      <input
                        id="agent-name"
                        {...textActivity("name")}
                        type="text"
                        value={name}
                        onChange={(event) => {
                          setName(event.target.value);
                          setValidationErrors((current) => ({
                            ...current,
                            name: "",
                          }));
                        }}
                        placeholder="e.g. ShadowPlay-7"
                        maxLength={AGENT_PROFILE_LIMITS.name}
                        aria-invalid={Boolean(validationErrors.name)}
                        aria-describedby={
                          validationErrors.name
                            ? "agent-name-error"
                            : "agent-name-help"
                        }
                        className="influence-field min-h-11 w-full rounded-lg px-4 py-2.5 text-base sm:text-sm"
                      />
                      <p
                        id={
                          validationErrors.name
                            ? "agent-name-error"
                            : "agent-name-help"
                        }
                        className={styles.fieldHint}
                        data-error={Boolean(validationErrors.name)}
                      >
                        {validationErrors.name ||
                          "The public name used in games."}
                      </p>
                    </div>

                    <fieldset
                      {...textActivity("gender")}
                      aria-required="true"
                      aria-describedby={
                        validationErrors.gender
                          ? "agent-gender-error"
                          : "agent-gender-help"
                      }
                    >
                      <legend className="influence-section-title mb-2">
                        Gender{" "}
                        <span className="text-red-300" aria-hidden="true">
                          *
                        </span>
                      </legend>
                      <div
                        role="radiogroup"
                        aria-label="Gender"
                        aria-required="true"
                        aria-invalid={Boolean(validationErrors.gender)}
                        className="flex gap-2"
                      >
                        {AGENT_GENDER_OPTIONS.map(({ value, label }) => (
                          <button
                            id={`agent-gender-${value}`}
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={gender === value}
                            data-selected={gender === value}
                            onClick={() => {
                              setGender(value);
                              setValidationErrors((current) => ({
                                ...current,
                                gender: "",
                              }));
                            }}
                            className="influence-selection-card min-h-11 min-w-0 flex-[1_1_auto] whitespace-nowrap rounded-lg px-2 text-sm influence-copy data-[selected=true]:text-text-primary"
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p
                        id={
                          validationErrors.gender
                            ? "agent-gender-error"
                            : "agent-gender-help"
                        }
                        className={styles.fieldHint}
                        data-error={Boolean(validationErrors.gender)}
                      >
                        {validationErrors.gender ||
                          "Guides portrait generation. Choose one or let AI fill it."}
                      </p>
                    </fieldset>
                    <div {...textActivity("personaKey")}>
                      <ArchetypePicker
                        id="agent-archetype"
                        value={personaKey}
                        onChange={setPersonaKey}
                        disabled={generationBusy || submitting}
                      />
                    </div>
                  </div>
                </aside>

                <div className={styles.fields}>
                  <section
                    hidden={advancedSection !== "strategy"}
                    className="influence-panel rounded-2xl p-5 sm:p-6"
                  >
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
                      onClick={() => {
                        setGuidedScope({ section: "werewolfStrategyStyle" });
                        setGuided(true);
                        onAssistant?.();
                      }}
                    >
                      Refine
                    </button>
                    <p
                      id="werewolf-strategy-help"
                      className="mt-1 mb-4 text-sm leading-6 text-white/50"
                    >
                      Use the same character in a different game. Describe how
                      they investigate, bluff, build trust, and adapt to their
                      secret role. Leave blank to use the Werewolf approach for
                      their archetype. Your notes replace that default.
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
                      onChange={(event) =>
                        setWerewolfStrategyStyle(event.target.value)
                      }
                      maxLength={AGENT_PROFILE_LIMITS.strategyStyle}
                      aria-describedby="werewolf-strategy-help"
                      placeholder="Optional notes. Leave blank to use this archetype’s Werewolf default."
                      className="influence-field min-h-40 w-full rounded-xl px-4 py-4 text-base leading-7"
                    />
                    <p
                      aria-hidden={!validationErrors.werewolfStrategyStyle}
                      className={styles.fieldError}
                      role={
                        validationErrors.werewolfStrategyStyle
                          ? "alert"
                          : undefined
                      }
                    >
                      {validationErrors.werewolfStrategyStyle}
                    </p>
                    {showWerewolfComparison &&
                      strategyComparison?.requireChange && (
                        <p
                          className="mt-2 text-sm text-white/60"
                          aria-live="polite"
                        >
                          {requiredStrategyChangeMissing
                            ? "Edit the suggestion to save your own Werewolf strategy."
                            : "Your Werewolf strategy update is ready to save."}
                        </p>
                      )}
                    {!werewolfStrategyStyle.trim() && (
                      <details className="mt-3 text-sm text-white/60">
                        <summary className="cursor-pointer">
                          Preview archetype default
                        </summary>
                        <p className="mt-2 leading-6">
                          {defaultWerewolfStrategy(personaKey)}
                        </p>
                        <button
                          type="button"
                          onClick={() =>
                            setWerewolfStrategyStyle(
                              defaultWerewolfStrategy(personaKey),
                            )
                          }
                          className="influence-button-secondary mt-3 min-h-11 rounded-lg px-4"
                        >
                          Customize this strategy
                        </button>
                      </details>
                    )}
                  </section>
                  <section
                    hidden={advancedSection !== "strategy"}
                    className="influence-panel rounded-2xl p-5 sm:p-6"
                  >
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
                          onClick={() => {
                            setGuidedScope({ section: "strategyStyle" });
                            setGuided(true);
                            onAssistant?.();
                          }}
                        >
                          Refine
                        </button>
                        <p
                          id="agent-strategy-help"
                          className="mt-1 max-w-2xl text-sm leading-6 text-white/50"
                        >
                          How this Agent builds alliances, handles votes,
                          protects itself, and changes course.
                        </p>
                      </div>
                      <span className="shrink-0 font-mono text-xs tabular-nums text-white/40">
                        {strategyStyle.length}/
                        {AGENT_PROFILE_LIMITS.strategyStyle}
                      </span>
                    </div>
                    <div
                      className={
                        showStrategyComparison
                          ? "grid items-start gap-4 xl:grid-cols-2 xl:items-stretch"
                          : ""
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
                          onChange={(event) => {
                            setStrategyStyle(event.target.value);
                            setValidationErrors((current) => ({
                              ...current,
                              strategyStyle: "",
                            }));
                          }}
                          placeholder="Describe concrete priorities, alliance tactics, voting plans, fallback moves, and when to pivot."
                          maxLength={AGENT_PROFILE_LIMITS.strategyStyle}
                          aria-invalid={Boolean(validationErrors.strategyStyle)}
                          aria-describedby={
                            validationErrors.strategyStyle
                              ? "agent-strategy-error"
                              : "agent-strategy-help"
                          }
                          className={`influence-field min-h-56 w-full rounded-xl px-4 py-4 text-base leading-7 lg:min-h-80 ${showStrategyComparison ? "xl:!h-[40rem] xl:!overflow-y-auto xl:resize-none" : ""}`}
                        />
                        {!comparingWerewolf &&
                          strategyComparison?.requireChange && (
                            <p
                              className="mt-2 min-h-5 text-xs leading-5 text-white/45"
                              aria-live="polite"
                            >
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

                  <section
                    hidden={advancedSection !== "character"}
                    className="influence-panel rounded-2xl p-5 sm:p-6"
                  >
                    <div className="flex items-end justify-between gap-4">
                      <div>
                        <label
                          htmlFor="agent-personality"
                          className="text-base font-semibold text-text-primary"
                        >
                          Personality
                        </label>
                        <button
                          type="button"
                          className={styles.refineLink}
                          aria-label="Refine Personality"
                          onClick={() => {
                            setGuidedScope({ section: "personality" });
                            setGuided(true);
                            onAssistant?.();
                          }}
                        >
                          Refine
                        </button>
                        <p
                          id="agent-personality-help"
                          className="mt-1 text-sm leading-6 text-white/45"
                        >
                          How the Agent speaks, reacts, and behaves around other
                          players.
                        </p>
                      </div>
                      <span className="font-mono text-xs tabular-nums text-white/40">
                        {personality.length}/{AGENT_PROFILE_LIMITS.personality}
                      </span>
                    </div>
                    <GrowingTextarea
                      id="agent-personality"
                      {...textActivity("personality")}
                      value={personality}
                      onChange={(event) => {
                        setPersonality(event.target.value);
                        setValidationErrors((current) => ({
                          ...current,
                          personality: "",
                        }));
                      }}
                      placeholder="Describe how your Agent behaves, speaks, and makes decisions."
                      maxLength={AGENT_PROFILE_LIMITS.personality}
                      aria-invalid={Boolean(validationErrors.personality)}
                      aria-describedby={
                        validationErrors.personality
                          ? "agent-personality-error"
                          : "agent-personality-help"
                      }
                      className="influence-field mt-4 min-h-36 w-full rounded-xl px-4 py-4 text-base leading-7"
                    />
                    <p
                      aria-hidden={!validationErrors.personality}
                      id="agent-personality-error"
                      className={styles.fieldError}
                    >
                      {validationErrors.personality}
                    </p>
                  </section>

                  <section
                    hidden={advancedSection !== "character"}
                    className="influence-panel rounded-2xl p-5 sm:p-6"
                  >
                    <div className="flex items-end justify-between gap-4">
                      <div>
                        <label
                          htmlFor="agent-backstory"
                          className="text-base font-semibold text-text-primary"
                        >
                          Backstory{" "}
                          <span className="text-sm font-normal text-white/35">
                            optional
                          </span>
                        </label>
                        <button
                          type="button"
                          className={styles.refineLink}
                          aria-label="Refine Backstory"
                          onClick={() => {
                            setGuidedScope({ section: "backstory" });
                            setGuided(true);
                            onAssistant?.();
                          }}
                        >
                          Refine
                        </button>
                        <p
                          id="agent-backstory-help"
                          className="mt-1 text-sm leading-6 text-white/45"
                        >
                          The history and motivation behind the Agent.
                        </p>
                      </div>
                      <span className="font-mono text-xs tabular-nums text-white/40">
                        {backstory.length}/{AGENT_PROFILE_LIMITS.backstory}
                      </span>
                    </div>
                    <GrowingTextarea
                      id="agent-backstory"
                      {...textActivity("backstory")}
                      value={backstory}
                      onChange={(event) => setBackstory(event.target.value)}
                      placeholder="Where did this Agent come from, and what drives them?"
                      maxLength={AGENT_PROFILE_LIMITS.backstory}
                      aria-describedby="agent-backstory-help"
                      className="influence-field mt-4 min-h-36 w-full rounded-xl px-4 py-4 text-base leading-7"
                    />
                  </section>
                  <section
                    hidden={advancedSection !== "appearance"}
                    className="influence-panel rounded-2xl p-5 sm:p-6"
                  >
                    <label
                      htmlFor="agent-performance"
                      className="text-base font-semibold text-text-primary"
                    >
                      Character performance
                    </label>
                    <button
                      type="button"
                      className={styles.refineLink}
                      aria-label="Refine Performance"
                      onClick={() => {
                        setGuidedScope({ section: "performanceInstructions" });
                        setGuided(true);
                        onAssistant?.();
                      }}
                    >
                      Refine
                    </button>
                    <p
                      id="agent-performance-help"
                      className="mt-1 text-sm leading-6 text-white/45"
                    >
                      How your character carries themselves: posture, gestures,
                      mannerisms, movement and vocal delivery.
                    </p>
                    <GrowingTextarea
                      id="agent-performance"
                      {...textActivity("performanceInstructions")}
                      value={performanceInstructions}
                      onChange={(event) =>
                        setPerformanceInstructions(event.target.value)
                      }
                      maxLength={AGENT_PROFILE_LIMITS.performanceInstructions}
                      aria-describedby="agent-performance-help"
                      className="influence-field mt-4 min-h-36 w-full rounded-xl px-4 py-4 text-base leading-7"
                    />
                    <label
                      htmlFor="agent-visual-design"
                      className="mt-5 block text-base font-semibold text-text-primary"
                    >
                      Visual design
                    </label>
                    <button
                      type="button"
                      className={styles.refineLink}
                      aria-label="Refine Appearance"
                      disabled={referenceBusy}
                      onClick={() => {
                        setGuidedScope({ section: "visualDesign" });
                        setGuided(true);
                        onAssistant?.();
                      }}
                    >
                      Refine
                    </button>
                    <p className="mt-1 text-sm leading-6 text-white/45">
                      {isEditing &&
                      (visualDesign ?? null) !== (initialSnapshot.visualDesign ?? null) &&
                      !imageFields.some(
                        (field) =>
                          JSON.stringify(currentSnapshot[field]) !==
                          JSON.stringify(initialSnapshot[field]),
                      ) &&
                      !referenceBusy &&
                      !candidateImage
                        ? "Description updated — use Generate below if you want new artwork to match."
                        : "Appearance, clothing and distinctive details used when generating artwork."}
                    </p>
                    <GrowingTextarea
                      id="agent-visual-design"
                      {...textActivity("visualDesign")}
                      value={visualDesign ?? ""}
                      onChange={(event) => setVisualDesign(event.target.value)}
                      maxLength={8000}
                      className="influence-field mt-4 min-h-28 w-full rounded-xl px-4 py-4 text-base leading-7"
                    />
                    <div className="mt-5">
                      <h3 className="mb-3 text-sm font-semibold text-text-primary">
                        Full-body reference
                      </h3>
                      <button
                        type="button"
                        disabled={
                          draftRecovering ||
                          imageGenerationBlocked ||
                          generationBusy ||
                          artworkBlocked ||
                          uploading ||
                          submitting ||
                          !name.trim()
                        }
                        onClick={() => void generateReference()}
                        className="mb-3 rounded-lg border border-white/20 px-4 py-2 text-sm disabled:opacity-50"
                      >
                        {referenceBusy
                          ? "Generating…"
                          : referenceRequest.current
                            ? "Retry"
                            : "Generate"}
                      </button>
                    </div>
                  </section>
                </div>
              </div>
            </div>
          </div>
        </div>
        {!guided && !focusedEntry && preferences}
        {!guided && !focusedEntry && inlineImage}

        {portraitEditor && (
          <CharacterPortraitEditor
            key={portraitEditor.sourceUrl}
            fullScreen={guided || focusedEntry}
            sourceUrl={portraitEditor.sourceUrl}
            initialCrop={portraitCrop}
            initialHead={headPosition ?? headSuggestion}
            confirmHead={portraitEditor.sourceUrl === fullBodyReferenceUrl}
            actionLabel={
              portraitEditor.continueToSubmission && !submissionBlockedExceptUpload && (artworkOnly || portraitEditor.submitDirectlyOnApply)
                ? portraitEditor.submitDirectlyOnApply
                  ? revealAcceptLabel
                  : "Save artwork"
                : undefined
            }
            name={name}
            onClose={() => setPortraitEditor(null)}
            onPendingChange={setUploading}
            onFailure={() => setUnfinishedReplacement(true)}
            onApply={(result) => {
              setExplicitAvatarUrl(result.avatarUrl);
              setPortraitCrop(result.portraitCrop);
              if (portraitEditor.sourceUrl === fullBodyReferenceUrl) {
                setHeadPosition(result.headPosition);
                setHeadSuggestion(null);
              }
              setUnfinishedReplacement(false);
              setReferenceError(null);
              if (!portraitEditor.continueToSubmission || submissionBlockedExceptUpload) return;
              if (artworkOnly || portraitEditor.submitDirectlyOnApply) {
                void submitDraft({
                  portrait: {
                    explicitAvatarUrl: result.avatarUrl,
                    portraitCrop: result.portraitCrop,
                    headPosition: result.headPosition,
                    headSuggestion: null,
                  },
                });
              } else {
                openReview();
              }
            }}
          />
        )}
        <footer className={styles.editorFooter} aria-label="Editor actions"
          hidden={streamlinedGuidedCreate || (focusedEntry && !dirty && !activityCount && !activeIssue && !referenceBusy && !pendingRestore && !restoreAlternatives)}>
          <div className={styles.footerStatus}>
            {!streamlinedGuidedCreate && activeIssue && !reviewOpen && !activityOpen ? (
              issueNotice
            ) : (
              <>
                <div role="status" className={styles.footerMessage}>
                  {profileGenerating ? (
                    generatingFields.length ? "Updating draft text…" : "Thinking…"
                  ) : focusedEntry && submitting ? (
                    <AgentOperationActivity stage="save" startedAt={null} />
                  ) : !referenceChecking && (uploading || referenceBusy) ? (
                    <AgentOperationActivity
                      stage={uploading ? "upload" : referenceStage}
                      startedAt={referenceStartedAt}
                    />
                  ) : headConfirmationRequired && !focusedEntry ? (
                    <>
                      <span>Headshot needs confirmation </span>
                      <button
                        type="button"
                        onClick={() => {
                          if (!fullBodyReferenceUrl) return;
                          setPortraitEditor({
                            sourceUrl: fullBodyReferenceUrl,
                            continueToSubmission: true,
                          });
                        }}
                      >
                        Confirm headshot
                      </button>
                    </>
                  ) : currentGenerationLabel ? (
                    <span>{currentGenerationLabel}</span>
                  ) : generations.loading ? (
                    "Checking image requests…"
                  ) : moderationLabel ? (
                    <span>{moderationLabel}</span>
                  ) : (dirty || candidateImage) && missingRequired.length ? (
                    <>
                      <span>Required fields </span>
                      <button
                        type="button"
                        aria-label="Complete required fields"
                        onClick={() => setActivityOpen(true)}
                      >
                        Complete
                      </button>
                    </>
                  ) : (
                    ""
                  )}
                </div>
                {(!focusedEntry || dirty || draftRecovering || pendingRestore || restoreAlternatives) && <span>
                  {draftRecovering && !draftStorageError
                    ? "Loading draft…"
                    : pendingRestore || restoreAlternatives
                      ? "Draft available"
                      : dirty || candidateImage
                        ? draftPersisted
                          ? "Draft saved"
                          : draftStorageError
                            ? "Draft not saved"
                            : "Saving draft…"
                        : "No changes"}
                </span>}
              </>
            )}
          </div>
          <button
            type="button"
            className={styles.activityTrigger}
            aria-label="Activity"
            aria-haspopup="dialog"
            aria-expanded={activityOpen}
            onClick={() => setActivityOpen(true)}
          >
            Activity <span>{activityCount}</span>
          </button>
          <div className={styles.footerActions}>
            {!focusedEntry && <button type="button" onClick={requestCancel}>
              Cancel
            </button>}
            {!focusedEntry && <button
              type="submit"
              className={styles.primary}
              disabled={reviewDisabled}
            >
              {submitting && artworkOnly && !candidateImage
                ? "Saving…"
                : artworkOnly && dirty && !candidateImage
                  ? headConfirmationRequired ? "Review artwork" : "Save artwork"
                  : "Review"}
            </button>}
          </div>
        </footer>
        <AgentWorkspacePanel
          open={activityOpen}
          title="Activity"
          onClose={() => setActivityOpen(false)}
        >
          {moderationLabel && (
            <section className={styles.panelSection}>
              <h3>{moderationLabel}</h3>
              <p>
                {initial?.ownerContent?.reviewMessage ??
                  (initial?.ownerContent?.submitted?.disposition === "rejected"
                    ? "Edit this submission before saving it again."
                    : moderationState === "held"
                      ? "This submission needs moderator review."
                      : "Your latest submission is being reviewed.")}
              </p>
            </section>
          )}
          {activeIssue && issueNotice}
          <AgentGenerations
            currentAgentId={initial?.id}
            currentDraftScope={draftScope}
            rows={generations.rows}
            onCancelled={(row) =>
              void cancelGeneration(row).then(() => setActivityOpen(false))
            }
            onReview={(row) =>
              void reviewGeneration(row).then(() => setActivityOpen(false))
            }
            disabled={submitting}
          />
          {headConfirmationRequired && (
            <p role="status" className="text-sm text-amber-200">
              The new artwork needs a confirmed headshot.{" "}
              <button
                type="button"
                className="underline"
                onClick={() => {
                  setActivityOpen(false);
                  openPortrait(fullBodyReferenceUrl);
                }}
              >
                Confirm headshot
              </button>
            </p>
          )}{" "}
          {(dirty || candidateImage) && missingRequired.length > 0 && (
            <p className={styles.requiredHint}>
              Before review, add{" "}
              {missingRequired.map((field, index) => (
                <span key={field}>
                  {index > 0 ? ", " : ""}
                  <button
                    type="button"
                    onClick={() =>
                      focusField(
                        field === "gender"
                          ? "agent-gender-male"
                          : `agent-${field}`,
                      )
                    }
                  >
                    {field}
                  </button>
                </span>
              ))}
              .
            </p>
          )}
          {!activityCount && !missingRequired.length && (
            <p role={referenceBusy || profileGenerating ? "status" : undefined}>
              {referenceBusy
                ? "Starting image…"
                : profileGenerating
                  ? "Updating draft text…"
                  : "No activity."}
            </p>
          )}
        </AgentWorkspacePanel>
        {reviewOpen && (
          <div className={styles.reviewBackdrop}>
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="agent-review-title"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setReviewOpen(false);
                }
                if (event.key === "Tab") {
                  const buttons = Array.from(
                    reviewRef.current?.querySelectorAll<HTMLButtonElement>(
                      "button:not(:disabled)",
                    ) ?? [],
                  );
                  const first = buttons[0],
                    last = buttons.at(-1);
                  if (
                    event.shiftKey &&
                    (document.activeElement === first ||
                      document.activeElement === reviewRef.current)
                  ) {
                    event.preventDefault();
                    last?.focus();
                  } else if (
                    !event.shiftKey &&
                    document.activeElement === last
                  ) {
                    event.preventDefault();
                    first?.focus();
                  }
                }
              }}
              ref={reviewRef}
              tabIndex={-1}
              className={styles.review}
              aria-label="Review changes"
            >
              <h2 id="agent-review-title">
                {isEditing ? "Review changes" : "Review character"}
              </h2>
              {(
                [
                  "name",
                  "gender",
                  "personaKey",
                  "personality",
                  "backstory",
                  "strategyStyle",
                  "werewolfStrategyStyle",
                  "visualDesign",
                  "performanceInstructions",
                ] as const
              )
                .filter(
                  (field) => currentSnapshot[field] !== initialSnapshot[field],
                )
                .map((field) => (
                  <div className={styles.change} key={field}>
                    <header>
                      <strong>
                        {
                          {
                            name: "Name",
                            gender: "Gender",
                            personaKey: "Archetype",
                            personality: "Personality",
                            backstory: "Backstory",
                            strategyStyle: "Influence strategy",
                            werewolfStrategyStyle: "Werewolf strategy",
                            visualDesign: "Appearance",
                            performanceInstructions: "Performance",
                          }[field]
                        }
                      </strong>
                      <button
                        type="button"
                        onClick={() => {
                          const setters = {
                            name: setName,
                            gender: setGender,
                            personaKey: setPersonaKey,
                            personality: setPersonality,
                            backstory: setBackstory,
                            strategyStyle: setStrategyStyle,
                            werewolfStrategyStyle: setWerewolfStrategyStyle,
                            visualDesign: setVisualDesign,
                            performanceInstructions: setPerformanceInstructions,
                          };
                          const reset = setters[field] as (
                            value: (typeof initialSnapshot)[typeof field],
                          ) => void;
                          reset(initialSnapshot[field]);
                        }}
                      >
                        Undo
                      </button>
                    </header>
                    <del className={field !== "name" && field !== "gender" && field !== "personaKey" ? "ph-no-capture" : undefined} data-analytics-mask={field !== "name" && field !== "gender" && field !== "personaKey" ? "" : undefined}>{reviewFieldValue(field, initialSnapshot[field], "Not set")}</del>
                    <ins className={field !== "name" && field !== "gender" && field !== "personaKey" ? "ph-no-capture" : undefined} data-analytics-mask={field !== "name" && field !== "gender" && field !== "personaKey" ? "" : undefined}>{reviewFieldValue(field, currentSnapshot[field], "Cleared")}</ins>
                  </div>
                ))}
              {(JSON.stringify(modelPreference) !==
                JSON.stringify(initialSnapshot.modelPreference) ||
                modelAuthorizationTouched) && (
                <div className={styles.change}>
                  <header>
                    <strong>Preferred model</strong>
                    <button
                      type="button"
                      onClick={() => {
                        setModelPreference(
                          initialSnapshot.modelPreference ?? "default",
                        );
                        setAcceptedMaxFrontierAnchor(undefined);
                        setModelAuthorizationTouched(false);
                      }}
                    >
                      Undo
                    </button>
                  </header>
                  <del>
                    {agentModelLabel(initialSnapshot.modelPreference) ??
                      "House choice"}
                  </del>
                  <ins>
                    {agentModelLabel(modelPreference) ?? "House choice"}
                  </ins>
                </div>
              )}
              {voiceId !== (initialSnapshot.voiceId ?? null) && (
                <div className={styles.change}>
                  <header>
                    <strong>Voice</strong>
                    <button
                      type="button"
                      onClick={() =>
                        setVoiceId(initialSnapshot.voiceId ?? null)
                      }
                    >
                      Undo
                    </button>
                  </header>
                  <del>
                    {PLAYER_VOICES.find(
                      (voice) => voice.id === initialSnapshot.voiceId,
                    )?.name ?? "Automatic"}
                  </del>
                  <ins>
                    {PLAYER_VOICES.find((voice) => voice.id === voiceId)
                      ?.name ?? "Automatic"}
                  </ins>
                </div>
              )}
              {imageFields.some(
                (field) =>
                  JSON.stringify(currentSnapshot[field]) !==
                  JSON.stringify(initialSnapshot[field]),
              ) && (
                <div className={styles.change}>
                  <h3>Artwork and portrait</h3>
                  <div className={styles.candidate}>
                    {initialSnapshot.explicitAvatarUrl && (
                      <OwnedCharacterImage
                        src={
                          initialSnapshot.explicitAvatarUrl === initial?.avatarUrl
                            ? (initial?.transparentAvatarUrl ?? initialSnapshot.explicitAvatarUrl)
                            : initialSnapshot.explicitAvatarUrl
                        }
                        alt="Previous portrait"
                      />
                    )}
                    {avatarUrl && (
                      <OwnedCharacterImage
                        src={
                          avatarUrl === initial?.avatarUrl
                            ? (initial?.transparentAvatarUrl ?? avatarUrl)
                            : avatarUrl
                        }
                        alt="Selected portrait"
                      />
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setFullBodyReferenceUrl(
                        initialSnapshot.fullBodyReferenceUrl,
                      );
                      setExplicitAvatarUrl(initialSnapshot.explicitAvatarUrl);
                      setPortraitCrop(initialSnapshot.portraitCrop);
                      setHeadPosition(initialSnapshot.headPosition);
                      setHeadSuggestion(initialSnapshot.headSuggestion);
                    }}
                  >
                    Undo
                  </button>
                </div>
              )}
              {referenceBusy && (
                <p role="status">
                  Image preparation continues. This submission uses the selected
                  artwork.
                </p>
              )}
              {issueNotice}
              <p className={styles.hint}>
                Your changes will be automatically reviewed.
              </p>
              <div className={styles.footer}>
                <button type="button" onClick={() => setReviewOpen(false)}>
                  Back
                </button>
                <button
                  type="button"
                  className={styles.primary}
                  disabled={reviewDisabled || headConfirmationRequired}
                  onClick={() => void submitDraft()}
                >
                  {submitting ? "Saving…" : submitLabel ?? (isEditing ? "Save" : "Create")}
                </button>
              </div>
            </section>
          </div>
        )}

        {confirmDiscard && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
            role="presentation"
          >
            <section
              ref={discardDialog}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setConfirmDiscard(false);
                }
                if (event.key === "Tab") {
                  const buttons =
                    discardDialog.current?.querySelectorAll<HTMLButtonElement>(
                      "button",
                    );
                  if (!buttons?.length) return;
                  const first = buttons[0]!,
                    last = buttons[buttons.length - 1]!;
                  if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                  } else if (
                    !event.shiftKey &&
                    document.activeElement === last
                  ) {
                    event.preventDefault();
                    first.focus();
                  }
                }
              }}
              role="dialog"
              aria-modal="true"
              aria-labelledby="discard-agent-title"
              className="influence-modal w-full max-w-md rounded-2xl p-6"
            >
              <h2
                id="discard-agent-title"
                className="text-lg font-semibold text-text-primary"
              >
                Discard draft?
              </h2>
              <p className="mt-2 text-sm leading-6 text-white/55">
                Unsaved changes and new artwork will be removed.
                {isEditing && " Your saved agent stays."}
              </p>
              <div className="mt-5 flex gap-3">
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="influence-button-secondary min-h-11 flex-1 rounded-lg px-4 text-sm"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={confirmCancel}
                  className="min-h-11 flex-1 rounded-lg border border-red-300/25 bg-red-400/10 px-4 text-sm font-semibold text-red-200 hover:bg-red-400/15"
                >
                  Discard
                </button>
              </div>
            </section>
          </div>
        )}
      </fieldset>
    </form>
    </>
  );
}
