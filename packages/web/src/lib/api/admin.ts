import type { ModelPreference } from "@influence/engine/game-model-routing";
import type { PersonaKey } from "./profiles";
import type { AuthenticatedPublicIdentity } from "./session-types";
import { apiFetch } from "./transport";

export interface AdminAgent {
  modelPreference?: ModelPreference;
  id: string;
  publicProfileAvailable: boolean;
  userId: string;
  name: string;
  backstory: string | null;
  personality: string;
  strategyStyle: string | null;
  personaKey: PersonaKey | null;
  avatarUrl: string | null;
  gamesPlayed: number;
  gamesWon: number;
  ownerWallet: string | null;
  ownerDisplayName: string | null;
  ownerPublicId?: string | null;
  ownerHandle?: string | null;
  ownerBannedAt?: string | null;
  archivedAt?: string | null;
  moderationRequired?: boolean;
  moderationStatus?: "approved" | "pending" | "rejected" | "unscreened";
  pendingModerationReviewId?: string | null;
  lastGameAt?: string | null;
  lastActivityAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listAdminAgents(): Promise<AdminAgent[]> {
  return apiFetch("/api/admin/agents");
}

export interface AdminAnonymousWindowStats {
  text_requests: number;
  visitors: number;
  failures: number;
  pending: number;
  unpriced: number;
  estimated_microusd: number;
  last_activity: string | null;
}

export interface AdminAnonymousOverview {
  last24h: AdminAnonymousWindowStats;
  last7d: AdminAnonymousWindowStats;
  last30d: AdminAnonymousWindowStats;
  source: "postgres" | "cloud_dynamodb" | "merged" | "cloud_unavailable";
  truncated: boolean;
  cloudError?: string | null;
  asOf: string;
}

export async function getAdminAnonymousOverview(): Promise<AdminAnonymousOverview> {
  return apiFetch("/api/admin/anonymous-overview");
}

export interface ModerationPendingCount {
  pendingCount: number;
  ordinaryPendingCount: number;
  escalatedPendingCount: number;
  flaggedPendingCount: number;
  scope: "all_queues" | "ordinary";
  asOf: string;
}

export async function getModerationPendingCount(): Promise<ModerationPendingCount> {
  return apiFetch("/api/moderation/pending-count");
}

export interface AdminRole {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  permissions: string[];
  createdAt: string;
}

export interface UserRoleAssignment {
  userId: string;
  roleId: string;
  roleName: string;
  grantedBy: string | null;
  grantedAt: string;
}

export interface AdminUser {
  canManageRoles: boolean;
  id: string;
  publicId: string;
  handle: string | null;
  deletedAt: string | null;
  bannedAt?: string | null;
  publicProfileId: string | null;
  walletAddress: string | null;
  displayName: string | null;
  publicIdentityOnboarding?: AuthenticatedPublicIdentity["publicIdentityOnboarding"] | null;
  roles: string[];
  permissions: string[];
  createdAt: string;
  gamesPlayed?: number;
  gamesWon?: number;
  lastGameAt?: string | null;
  isServiceAccount?: boolean;
  isSynthetic?: boolean;
  agentCount?: number;
  activeAgentCount?: number;
  inferenceRequests30d?: number;
  inferenceSpendMicrousd30d?: number;
  lastInferenceAt?: string | null;
  inferencePaused?: boolean;
  lastActivityAt?: string | null;
}

export type AdminDeploymentAdmissionPhase = "draining" | "validating" | "switching" | "accepting" | "restoring";

export interface AdminDeploymentAdmissionStatus {
  schemaVersion: 1;
  admissionBlocked: boolean;
  activeGameCount: number;
  lease: null | {
    id: string;
    revision: number;
    candidateSha: string;
    sourceRepository: string;
    workflowRunId: number;
    workflowRunAttempt: number;
    actor: string;
    phase: AdminDeploymentAdmissionPhase;
    status: "active";
    acquiredAt: string;
    heartbeatAt: string;
    expiresAt: string;
    absoluteDeadlineAt: string;
    canResume: boolean;
  };
}

export interface AdminDeploymentAdmissionResumeResult {
  schemaVersion: 1;
  outcome: "revoked" | "already_resumed";
  leaseId: string;
  revision: number;
}

export type AdminProviderHealthState = "closed" | "open" | "probing";
export type AdminProviderHealthReason =
  | "authentication"
  | "configuration"
  | "service_error"
  | "transport_timeout"
  | "transport_error";

export interface AdminProviderHealthStatus {
  scopeKey: string;
  scopeKind: "provider" | "entry";
  providerProfileId: string;
  catalogId: string | null;
  state: AdminProviderHealthState;
  reason: AdminProviderHealthReason | null;
  revision: number;
  consecutiveFailureCount: number;
  windowStartedAt: string | null;
  openedAt: string | null;
  cooldownUntil: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  lastAttemptId: string | null;
  lastProbeEvidenceId: string | null;
  probeLeaseOwner: string | null;
  probeLeaseExpiresAt: string | null;
  lastProbeAt: string | null;
  updatedAt: string;
}

export interface AdminProviderHealthResponse {
  schemaVersion: 1;
  dailyAdmissionPaused: boolean;
  affectedDailyPrimaryScopeKeys: string[];
  providers: AdminProviderHealthStatus[];
}

export interface AdminProviderHealthProbeResponse {
  schemaVersion: 1;
  target: {
    scopeKey: string;
    providerProfileId: string;
    catalogId: string;
    modelId: string;
  };
  outcome: { kind: string; message?: string; retryable?: boolean };
  status: AdminProviderHealthStatus;
}

export async function listRoles(): Promise<AdminRole[]> {
  return apiFetch("/api/admin/roles");
}

type RoleAssignmentTarget = { userId: string } | { publicId: string };
export async function assignRole(target: RoleAssignmentTarget, roleId: string): Promise<UserRoleAssignment> {
  return apiFetch("/api/admin/user-roles", {
    method: "POST",
    body: JSON.stringify({ ...target, roleId }),
  });
}

export async function revokeRole(target: RoleAssignmentTarget, roleId: string): Promise<void> {
  await apiFetch("/api/admin/user-roles", {
    method: "DELETE",
    body: JSON.stringify({ ...target, roleId }),
  });
}

export async function listAdminUsers(): Promise<AdminUser[]> {
  return apiFetch("/api/admin/users");
}

export async function getAdminDeploymentAdmission(): Promise<AdminDeploymentAdmissionStatus> {
  return apiFetch("/api/admin/deployment-admission");
}

export async function resumeAdminDeploymentAdmission(
  leaseId: string,
  revision: number,
  reason: string,
): Promise<AdminDeploymentAdmissionResumeResult> {
  return apiFetch(`/api/admin/deployment-admission/${encodeURIComponent(leaseId)}/resume`, {
    method: "POST",
    body: JSON.stringify({ revision, reason }),
  });
}

export async function getAdminProviderHealth(): Promise<AdminProviderHealthResponse> {
  return apiFetch("/api/admin/provider-health");
}

export async function probeAdminProviderHealth(scopeKey: string): Promise<AdminProviderHealthProbeResponse> {
  return apiFetch(`/api/admin/provider-health/${encodeURIComponent(scopeKey)}/probe`, {
    method: "POST",
  });
}
