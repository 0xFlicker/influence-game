import type { CharacterHeadPosition } from "@influence/engine/character-portrait";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import type { AgentEntryIntent } from "../agent-entry";
import { getConversionSessionId } from "../product-analytics";
import { ApiError } from "./errors";
import type { PersonaKey } from "./profiles";
import { apiFetch } from "./transport";

export type AgentContentSnapshot = Pick<
  SavedAgent,
  | "name"
  | "personality"
  | "personaKey"
  | "gender"
  | "backstory"
  | "strategyStyle"
  | "werewolfStrategyStyle"
  | "performanceInstructions"
  | "visualDesign"
  | "avatarUrl"
  | "fullBodyReferenceUrl"
  | "portraitCrop"
  | "headPosition"
  | "modelPreference"
>;

export interface SavedAgent {
  profileHref?: string | null;
  transparentBodyUrl?: string | null;
  transparentAvatarUrl?: string | null;
  submittedArtwork?: { imageUrl: string | null; hasFullBody: boolean } | null;
  reviewState?: "accepted" | "reviewing" | "held";
  voiceId?: string | null;
  entryIntent?: AgentEntryIntent | null;
  visualActivity?: { id?: string; status: string; stage: string; message?: string | null } | null;
  modelPreference?: ModelPreference;
  ownerContent?: {
    entryIntent?: AgentEntryIntent | null;
    reviewMessage?: string | null;
    reviewState?: "accepted" | "reviewing" | "held";
    voiceId?: string | null;
    published: AgentContentSnapshot | null;
    submitted: {
      revisionId: string;
      content: AgentContentSnapshot;
      disposition: "allowed" | "rejected" | null;
      held: boolean;
      status: string | null;
    } | null;
    availability: "archived" | "withheld" | "available";
    moderationVersion: number;
  };
  contentRevisionId?: string | null;
  latestContentRevisionId?: string | null;
  moderationRequired?: boolean;
  visualDesign?: string | null;
  headPosition?: CharacterHeadPosition | null;
  portraitCrop?: { sourceUrl: string; x: number; y: number; width: number; height: number } | null;
  id: string;
  name: string;
  backstory: string | null;
  personality: string;
  strategyStyle: string | null;
  werewolfStrategyStyle?: string | null;
  personaKey: PersonaKey | null;
  gender?: AgentGender | null;
  avatarUrl: string | null;
  fullBodyReferenceUrl?: string | null;
  performanceInstructions?: string | null;
  gamesPlayed: number;
  gamesWon: number;
  profileRevisionId?: string | null;
  createdAt: string;
  updatedAt: string;
  receipt?: AgentMutationReceipt;
}

export interface AgentMutationReceipt {
  contentRevisionId?: string;
  moderationRecordId?: string;
  publication?: "published" | "reviewing" | "held";
  schemaVersion: 1;
  operation: "created" | "updated";
  agent: {
    agentProfileId: string;
    identityDisposition: "created" | "preserved";
  };
  profileRevision: {
    revisionId: string;
    ordinal: number;
    outcome: "created" | "preserved";
    active: true;
  };
  dailyFree: "not_enrolled" | "preserved_follows_profile";
  waitingSeats: {
    total: number;
    reconciled: number;
    alreadyCurrent: number;
    crossedFreeze: number;
    games: Array<{
      gameId: string;
      slug: string;
      disposition: "reconciled" | "already_current" | "crossed_freeze";
      effectiveRevisionId: string | null;
    }>;
    truncatedCount: number;
  };
  frozenSeats: { unchanged: number };
  warnings: string[];
}

export interface AgentProfileWriteParams {
  entryIntent?: Exclude<AgentEntryIntent, { flow: "update" }>;
  voiceId?: string | null;
  modelPreference?: ModelPreference;
  acceptedMaxFrontierAnchor?: number;
  submissionId?: string;
  expectedContentRevisionId?: string | null;
  visualDesign?: string | null;
  headPosition?: CharacterHeadPosition | null;
  portraitCrop?: { sourceUrl: string; x: number; y: number; width: number; height: number } | null;
  name: string;
  personality: string;
  backstory?: string;
  strategyStyle?: string;
  werewolfStrategyStyle?: string;
  personaKey?: PersonaKey;
  gender: AgentGender;
  avatarUrl?: string;
  fullBodyReferenceUrl?: string | null;
  performanceInstructions?: string;
  avatarGenerationRequestId?: string;
}

export interface CreateAgentParams extends AgentProfileWriteParams {
  creationRequestId: string;
}

export const AGENT_GENDER_OPTIONS = [
  { value: "male", label: "Male" },
  { value: "female", label: "Female" },
  { value: "non-binary", label: "Non-binary" },
] as const;

export type AgentGender = (typeof AGENT_GENDER_OPTIONS)[number]["value"];

export type UpdateAgentParams = Partial<AgentProfileWriteParams> & {
  sourceReviewId?: string;
  expectedRevisionId?: string;
};

export async function listAgents(signal?: AbortSignal): Promise<SavedAgent[]> {
  return apiFetch("/api/agent-profiles", { cache: "no-store", signal });
}

export async function getAgent(id: string): Promise<SavedAgent> {
  return apiFetch(`/api/agent-profiles/${encodeURIComponent(id)}`, { cache: "no-store" });
}

export async function getAgentByCreationRequestId(creationRequestId: string): Promise<SavedAgent | null> {
  try {
    return await apiFetch(`/api/agent-profiles/creation-requests/${encodeURIComponent(creationRequestId)}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function createAgent(params: CreateAgentParams): Promise<SavedAgent> {
  return apiFetch("/api/agent-profiles", {
    method: "POST",
    body: JSON.stringify({ ...params, posthogSessionId: getConversionSessionId() }),
  });
}

export async function updateAgent(id: string, params: UpdateAgentParams): Promise<SavedAgent> {
  return apiFetch(`/api/agent-profiles/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ ...params, posthogSessionId: getConversionSessionId() }),
  });
}

export async function deleteAgent(id: string): Promise<void> {
  await apiFetch(`/api/agent-profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export interface AgentVisualUpdate {
  needsUpdate: boolean;
  job: {
    id: string;
    status: "queued" | "processing" | "failed" | "conflict" | "completed" | "held";
    stage: "details" | "body" | "head" | "portrait" | "saving";
    updatedAt: string;
    errorCode: string | null;
    message: string | null;
  } | null;
}
export function getAgentVisualUpdate(id: string) {
  return apiFetch<AgentVisualUpdate>(`/api/agent-profiles/${encodeURIComponent(id)}/visual-update`);
}
export function startAgentVisualUpdate(id: string) {
  return apiFetch<AgentVisualUpdate>(`/api/agent-profiles/${encodeURIComponent(id)}/visual-update`, {
    method: "POST",
  });
}

/** Clear only the completed target; another tab may have selected a new destination. */
export async function clearAgentEntryIntent(id: string, intent: AgentEntryIntent) {
  if (intent.flow === "update" || (intent.flow === "daily_free" && !intent.seasonId)) return;
  await apiFetch(`/api/agent-profiles/${encodeURIComponent(id)}/entry-intent`, {
    method: "DELETE",
    body: JSON.stringify(intent),
  });
}
