import type { AgentCreationAction, CharacterField } from "@influence/engine/agent-creation-assistant";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import type { CharacterHeadPosition, PortraitCrop } from "@influence/engine/character-portrait";
import type { AgentGender } from "./agents";
import { postVerificationProof } from "./http";
import type { PersonaKey } from "./profiles";
import { apiFetch } from "./transport";

export interface CharacterImageDraft {
  basedOn?: { name: string; personaKey: string; visualDesign: string; performanceInstructions: string };
  requestId: string;
  fullBodyReferenceUrl: string;
  width: number;
  height: number;
  headSuggestion?: CharacterHeadPosition | null;
  avatarUrl: string | null;
  portraitCrop: PortraitCrop | null;
  cropWarning: string | null;
}
export interface GeneratePersonalityParams {
  selectedFields?: CharacterField[];
  changeRequest?: string;
  allowPersonaChange?: boolean;
  creationTraitIds?: string[];
  traits?: string;
  occupation?: string;
  backstoryIdea?: string;
  archetype?: string;
  name?: string;
  gender?: AgentGender;
  existingProfile?: {
    name?: string;
    backstory?: string;
    personality?: string;
    strategyStyle?: string;
    werewolfStrategyStyle?: string;
    performanceInstructions?: string;
    visualDesign?: string;
    avatarUrl?: string | null;
    fullBodyReferenceUrl?: string | null;
    personaKey?: string;
    gender?: AgentGender;
  };
}

export interface GeneratePersonalityResult {
  introQuips: string[];
  performanceInstructions: string;
  visualDesign: string;
  name: string;
  backstory: string | null;
  personality: string;
  strategyStyle: string | null;
  werewolfStrategyStyle: string | null;
  personaKey: PersonaKey;
  gender: AgentGender;
}

export interface AnonymousUsageSummary {
  used: boolean;
  count?: number;
  limit?: number;
  remaining?: number;
  humanSessionValid?: boolean;
}

export interface AnonymousCreationTurn {
  action?: AgentCreationAction;
  reply: string;
  profile: GeneratePersonalityResult | null;
  updatedFields?: CharacterField[];
  continuationToken?: string;
  usage?: {
    used: boolean;
    count: number;
    limit: number;
    remaining: number;
  };
}

export interface AgentCreationTurnRequest {
  message: string;
  creationTraitIds: AgentCreationTraitId[];
  history?: string[];
  draft?: Partial<Record<CharacterField, string>>;
  sections?: CharacterField[];
  hasImage?: boolean;
  editing?: boolean;
  continuationToken?: string;
}

export interface AgentCreationTurnResponse {
  action: AgentCreationAction;
  reply: string;
  profile: GeneratePersonalityResult | null;
  updatedFields: CharacterField[];
  continuationToken?: string;
}

export async function runAgentCreationTurn(
  input: AgentCreationTurnRequest,
): Promise<AgentCreationTurnResponse> {
  return apiFetch("/api/agent-profiles/creation-turn", {
    method: "POST",
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(60_000),
  });
}

export async function getAnonymousCharacterUsage(signal?: AbortSignal): Promise<AnonymousUsageSummary> {
  const timeout = AbortSignal.timeout(15_000);
  return apiFetch("/api/agent-profiles/anonymous", {
    credentials: "include",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

export async function warmAnonymousHumanVerification(
  turnstileToken: string,
  signal?: AbortSignal,
): Promise<{
  verified: true;
  anonymousProof: string;
  expiresAt?: string;
  db: "warm" | "waking" | "cold";
}> {
  return postVerificationProof("/api/agent-profiles/anonymous/warm", turnstileToken, signal);
}

export interface GenerateAnonymousCharacterOptions {
  turnstileToken?: string;
  history?: string[];
  draft?: Partial<Record<CharacterField, string>>;
  sections?: CharacterField[];
  stage?: "soul" | "full";
  continuationToken?: string;
}

export async function generateAnonymousCharacter(
  message: string,
  creationTraitIds: AgentCreationTraitId[],
  turnstileOrOptions?: string | GenerateAnonymousCharacterOptions,
): Promise<AnonymousCreationTurn> {
  const options: GenerateAnonymousCharacterOptions =
    typeof turnstileOrOptions === "string"
      ? { turnstileToken: turnstileOrOptions }
      : (turnstileOrOptions ?? {});
  return apiFetch("/api/agent-profiles/anonymous", {
    method: "POST",
    credentials: "include",
    body: JSON.stringify({
      message,
      creationTraitIds,
      ...(options.turnstileToken ? { turnstileToken: options.turnstileToken } : {}),
      ...(options.history?.length ? { history: options.history } : {}),
      ...(options.draft ? { draft: options.draft } : {}),
      ...(options.sections?.length ? { sections: options.sections } : {}),
      ...(options.stage ? { stage: options.stage } : {}),
      ...(options.continuationToken ? { continuationToken: options.continuationToken } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });
}

export interface AnonymousVisualDesignRequest {
  name: string;
  gender: string;
  personaKey: string;
  personality: string;
  backstory: string;
  performanceInstructions?: string;
  existingVisualDesign?: string;
  creationTraitIds: AgentCreationTraitId[];
  visualNote?: string;
  turnstileToken?: string;
}

export async function generateAnonymousVisualDesign(
  input: AnonymousVisualDesignRequest,
  signal?: AbortSignal,
): Promise<{ visualDesign: string; db: "warm" | "waking" }> {
  return apiFetch("/api/agent-profiles/anonymous/visual-design", {
    method: "POST",
    credentials: "include",
    body: JSON.stringify(input),
    signal: signal ?? AbortSignal.timeout(45_000),
  });
}

export async function generatePersonality(
  params: GeneratePersonalityParams,
): Promise<GeneratePersonalityResult> {
  return apiFetch("/api/agent-profiles/generate", {
    method: "POST",
    body: JSON.stringify(params),
  });
}
