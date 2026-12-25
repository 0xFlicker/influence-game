import { apiFetch } from "./api";

export type AgentMemoryGameKind = "influence" | "werewolf";
export type AgentMemoryNoteStatus = "approved" | "pending";
export type AgentMemoryPublicQuoteStance = "helped" | "hindered";

export type AgentMemoryTrustStance =
  | "trusted_ally"
  | "cautious"
  | "rival"
  | "unpredictable"
  | "neutral";

export interface AgentMemoryPlaybookNote {
  id: string;
  note: string;
  status?: AgentMemoryNoteStatus;
  sourceGameId: string | null;
  sourceGameSlug?: string | null;
  createdAt?: string;
  updatedAt: string;
}

export interface AgentMemoryOpponentDossier {
  opponentProfileId: string;
  opponentName: string;
  gameKind: AgentMemoryGameKind;
  gamesTogether: number;
  trustStance: AgentMemoryTrustStance;
  impression: string;
  lastGameId: string;
  lastGameSlug: string | null;
  updatedAt: string;
}

export interface AgentMemoryPublicQuote {
  id: string;
  opponentKey: string;
  opponentProfileId: string | null;
  opponentName: string;
  opponentAvatarUrl: string | null;
  gameId: string;
  gameSlug: string | null;
  gameTitle: string | null;
  gameKind: AgentMemoryGameKind;
  isPublicGame: boolean;
  impactScore: number;
  stance: AgentMemoryPublicQuoteStance;
  quote: string;
  createdAt: string;
}

export interface AgentMemoryGameEntry {
  gameId: string;
  gameSlug: string | null;
  gameKind: AgentMemoryGameKind;
  outcomeSummary: string;
  takeaway: string;
  compactedAt: string;
}

export interface AgentMemoryNotebookDocument {
  schemaVersion: 1 | 2;
  influencePlaybook: AgentMemoryPlaybookNote[];
  werewolfPlaybook: AgentMemoryPlaybookNote[];
  pendingInfluencePlaybook?: AgentMemoryPlaybookNote[];
  pendingWerewolfPlaybook?: AgentMemoryPlaybookNote[];
  opponents: AgentMemoryOpponentDossier[];
  publicQuotes?: AgentMemoryPublicQuote[];
  recentGames: AgentMemoryGameEntry[];
}

export interface AgentMemoryCompactionJobSummary {
  id: string;
  gameId: string;
  gameSlug: string | null;
  gameKind: AgentMemoryGameKind;
  status: "queued" | "processing" | "completed" | "failed" | "skipped";
  attempt: number;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AgentMemoryNotebookView {
  agentProfileId: string;
  agentName: string;
  memoryAutoApply: boolean;
  publicImpressionsEnabled: boolean;
  entitled: boolean;
  hasGameMasterPass: boolean;
  privileged: boolean;
  paused: boolean;
  version: number;
  compactedGameCount: number;
  pendingInfluenceCount: number;
  pendingWerewolfCount: number;
  lastCompactedGameId: string | null;
  lastCompactedAt: string | null;
  notebook: AgentMemoryNotebookDocument;
  recentJobs: AgentMemoryCompactionJobSummary[];
}

export interface AgentMemoryPendingBadge {
  totalPending: number;
  influencePending: number;
  werewolfPending: number;
}

export async function getAgentMemoryBadges(): Promise<
  Record<string, AgentMemoryPendingBadge>
> {
  const res = await apiFetch<{
    badges: Record<string, AgentMemoryPendingBadge>;
  }>("/api/agent-memory/badges");
  return res.badges ?? {};
}

export async function getAgentMemoryNotebook(
  agentProfileId: string,
): Promise<AgentMemoryNotebookView> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory`,
  );
}

export async function updateAgentMemorySettings(
  agentProfileId: string,
  settings: {
    memoryAutoApply?: boolean;
    publicImpressionsEnabled?: boolean;
  },
): Promise<{
  memoryAutoApply: boolean;
  publicImpressionsEnabled: boolean;
  entitled: boolean;
}> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/settings`,
    {
      method: "PATCH",
      body: JSON.stringify(settings),
    },
  );
}

export async function decideAgentMemoryNote(
  agentProfileId: string,
  noteId: string,
  gameKind: AgentMemoryGameKind,
  decision: "approve" | "dismiss",
): Promise<AgentMemoryNotebookView> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/notes/${encodeURIComponent(noteId)}/decision`,
    {
      method: "POST",
      body: JSON.stringify({ gameKind, decision }),
    },
  );
}

export async function editAgentMemoryNote(
  agentProfileId: string,
  noteId: string,
  gameKind: AgentMemoryGameKind,
  note: string,
): Promise<AgentMemoryNotebookView> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/notes/${encodeURIComponent(noteId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ gameKind, note }),
    },
  );
}

export async function deleteAgentPublicQuote(
  agentProfileId: string,
  quoteId: string,
): Promise<AgentMemoryNotebookView> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/quotes/${encodeURIComponent(quoteId)}`,
    { method: "DELETE" },
  );
}

export async function clearAgentMemoryNotebook(
  agentProfileId: string,
  gameKind?: AgentMemoryGameKind,
): Promise<AgentMemoryNotebookView> {
  const query = gameKind ? `?gameKind=${encodeURIComponent(gameKind)}` : "";
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory${query}`,
    { method: "DELETE" },
  );
}

export async function requestAgentMemoryCompaction(
  agentProfileId: string,
  gameId: string,
): Promise<{ jobId: string; status: string }> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/compact`,
    {
      method: "POST",
      body: JSON.stringify({ gameId }),
    },
  );
}
