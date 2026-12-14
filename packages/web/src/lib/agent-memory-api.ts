import { apiFetch } from "./api";

export type AgentMemoryGameKind = "influence" | "werewolf";

export type AgentMemoryTrustStance =
  | "trusted_ally"
  | "cautious"
  | "rival"
  | "unpredictable"
  | "neutral";

export interface AgentMemoryPlaybookNote {
  id: string;
  note: string;
  sourceGameId: string | null;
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

export interface AgentMemoryGameEntry {
  gameId: string;
  gameSlug: string | null;
  gameKind: AgentMemoryGameKind;
  outcomeSummary: string;
  takeaway: string;
  compactedAt: string;
}

export interface AgentMemoryNotebookDocument {
  schemaVersion: 1;
  influencePlaybook: AgentMemoryPlaybookNote[];
  werewolfPlaybook: AgentMemoryPlaybookNote[];
  opponents: AgentMemoryOpponentDossier[];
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
  memoryEnabled: boolean;
  entitled: boolean;
  hasGameMasterPass: boolean;
  privileged: boolean;
  paused: boolean;
  version: number;
  compactedGameCount: number;
  lastCompactedGameId: string | null;
  lastCompactedAt: string | null;
  notebook: AgentMemoryNotebookDocument;
  recentJobs: AgentMemoryCompactionJobSummary[];
}

export async function getAgentMemoryNotebook(
  agentProfileId: string,
): Promise<AgentMemoryNotebookView> {
  return apiFetch(`/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory`);
}

export async function setAgentMemoryEnabled(
  agentProfileId: string,
  memoryEnabled: boolean,
): Promise<{ memoryEnabled: boolean; entitled: boolean }> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/settings`,
    {
      method: "PATCH",
      body: JSON.stringify({ memoryEnabled }),
    },
  );
}

export async function updateAgentMemoryPlaybook(
  agentProfileId: string,
  gameKind: AgentMemoryGameKind,
  notes: string[],
): Promise<AgentMemoryNotebookView> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/playbook`,
    {
      method: "PUT",
      body: JSON.stringify({ gameKind, notes }),
    },
  );
}

export async function forgetAgentMemoryOpponent(
  agentProfileId: string,
  opponentProfileId: string,
  gameKind?: AgentMemoryGameKind,
): Promise<AgentMemoryNotebookView> {
  const query = gameKind ? `?gameKind=${encodeURIComponent(gameKind)}` : "";
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory/opponents/${encodeURIComponent(opponentProfileId)}${query}`,
    { method: "DELETE" },
  );
}

export async function clearAgentMemoryNotebook(
  agentProfileId: string,
): Promise<AgentMemoryNotebookView> {
  return apiFetch(
    `/api/agent-profiles/${encodeURIComponent(agentProfileId)}/memory`,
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
